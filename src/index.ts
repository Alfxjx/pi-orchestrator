import type { Model } from "@earendil-works/pi-ai";
import { compact } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  isThinkingLevel,
  loadConfig,
  modelKey,
  parseModelKey,
  resolveEffort,
  saveConfig,
  supportedEfforts,
  type OrchestratorConfig,
} from "./config.js";
import { EXECUTOR_TOOL_NAMES } from "./executor.js";
import { PathLockManager } from "./locks.js";
import { checkBashReadOnly, mainActiveToolsFor } from "./permissions.js";
import { ORCH_COMPACT_INSTRUCTIONS, ORCH_PROMPT } from "./prompts.js";
import { ExecutorPoolScheduler } from "./pool.js";
import { createVirtualModelDefinition } from "./router.js";
import { registerOrchestratorTools } from "./tools.js";
import { formatSettings, showSettingsDialog } from "./ui.js";

const ORCH_MODE_ENTRY = "orch-mode";

export default function orchestratorExtension(pi: ExtensionAPI): void {
  pi.registerFlag("orchestrator-planner", { description: "Planner (lead) model as provider/id", type: "string" });
  pi.registerFlag("orchestrator-flash", { description: "Flash (fallback executor) model as provider/id", type: "string" });
  pi.registerFlag("orchestrator-planner-effort", { description: "Planner thinking effort", type: "string" });
  pi.registerFlag("orchestrator-flash-effort", { description: "Flash thinking effort", type: "string" });

  let config = loadConfig();
  const poolScheduler = new ExecutorPoolScheduler();
  const pathLocks = new PathLockManager();
  const activeExecutors = new Map<string, string>();
  let enabledOverride: boolean | undefined;
  let baseTools: string[] | undefined;
  let lastCtx: ExtensionContext | undefined;

  function getConfig(): OrchestratorConfig {
    if (!config) throw new Error("Orchestrator 模型配置尚未初始化");
    return config;
  }

  function isEnabled(ctx: ExtensionContext): boolean {
    return enabledOverride ?? (ctx.model?.provider === "orchestrator" && ctx.model.id === "auto");
  }

  function restoreBaseTools(): void {
    if (!baseTools) return;
    pi.setActiveTools(baseTools);
    baseTools = undefined;
  }

  function ensureTools(ctx: ExtensionContext): void {
    if (!isEnabled(ctx)) {
      restoreBaseTools();
      return;
    }
    if (!baseTools) {
      baseTools = pi.getActiveTools().filter((name) =>
        !EXECUTOR_TOOL_NAMES.includes(name as typeof EXECUTOR_TOOL_NAMES[number]) && !name.startsWith("orchestrator_")
      );
    }
    const desired = mainActiveToolsFor(baseTools);
    const current = pi.getActiveTools();
    if (current.length !== desired.length || desired.some((name, index) => current[index] !== name)) {
      pi.setActiveTools(desired);
    }
  }

  function refreshUi(ctx: ExtensionContext): void {
    lastCtx = ctx;
    if (!isEnabled(ctx)) {
      ctx.ui.setStatus("orch", undefined);
      return;
    }
    const activeModels = [...activeExecutors.values()].filter((v) => v && v !== "准备中…");
    ctx.ui.setStatus(
      "orch",
      activeExecutors.size > 0
        ? `Orch · ${activeExecutors.size} Executor 运行中${activeModels.length ? ` (${activeModels.map(shortLabel).join(", ")})` : ""}`
        : "Orch · 开启",
    );
  }

  registerOrchestratorTools(pi, {
    getConfig,
    poolScheduler,
    pathLocks,
    setActiveModel(toolCallId, model) {
      if (model === undefined) activeExecutors.delete(toolCallId);
      else activeExecutors.set(toolCallId, model);
      if (lastCtx) refreshUi(lastCtx);
    },
  });

  pi.registerVirtualModel(createVirtualModelDefinition({ getConfig }));

  pi.on("session_start", (_event, ctx) => {
    lastCtx = ctx;
    if (!config) config = createDefaultConfig(ctx, pi.getSettings());
    applyCliModelOverrides(ctx);
    restoreModeOverride(ctx);
    ensureTools(ctx);
    refreshUi(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    lastCtx = ctx;
    restoreModeOverride(ctx);
    ensureTools(ctx);
    refreshUi(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    lastCtx = ctx;
    if (!isEnabled(ctx)) {
      restoreBaseTools();
      return;
    }
    ensureTools(ctx);
    if (event.systemPromptOptions && event.systemPromptOptions.sections) {
      event.systemPromptOptions.sections["orchestrator"] = ORCH_PROMPT;
      return {};
    }
    return { systemPrompt: `${event.systemPrompt}\n\n${ORCH_PROMPT}` };
  });

  pi.on("tool_call", (event, ctx) => {
    if (!isEnabled(ctx)) return;
    if (event.toolName === "edit" || event.toolName === "write" || event.toolName === "powershell") {
      return {
        block: true,
        reason: "Orchestrator 模式下前台主模型不直接修改文件，请使用 delegate_execution 委派 Executor 完成写入（在 task/context/files/verification 参数中写明目标与验收）。",
      };
    }
    if (event.toolName === "bash") {
      const input = event.input as { command?: unknown } | undefined;
      const check = checkBashReadOnly(typeof input?.command === "string" ? input.command : "");
      if (!check.ok) return { block: true, reason: check.reason };
    }
  });

  pi.on("cache_warming_decision", (event, ctx) => {
    if (!isEnabled(ctx)) return;
    if (activeExecutors.size === 0) return;
    if (event.action !== "warm") return { action: "warm" as const };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!isEnabled(ctx)) return;
    const model = resolveCompactionModel(ctx);
    if (!model) return;
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) return;
      const instructions = [event.customInstructions, ORCH_COMPACT_INSTRUCTIONS].filter(Boolean).join("\n\n");
      const result = await compact(
        event.preparation,
        model,
        auth.apiKey,
        auth.headers as Record<string, string> | undefined,
        instructions,
        event.signal,
        ctx.thinkingLevel,
        undefined,
        auth.env,
      );
      return { compaction: result };
    } catch {
      return;
    }
  });

  pi.on("agent_settled", (_event, ctx) => {
    refreshUi(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
    ensureTools(ctx);
    refreshUi(ctx);
  });

  pi.registerCommand("orch", {
    description: "Orchestrator 开关与模型池：/orch [on|off|status|pool <profile> <provider/id>...|pool-clear <profile>]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const action = parts[0]?.toLowerCase();

      if (!action) {
        setEnabled(!isEnabled(ctx), ctx);
        return;
      }
      if (action === "on") {
        setEnabled(true, ctx);
        return;
      }
      if (action === "off") {
        setEnabled(false, ctx);
        return;
      }
      if (action === "status") {
        showOrchStatus(ctx);
        return;
      }
      if (action === "pool" && parts[1] && parts.length >= 3) {
        const profile = parts[1]!;
        const refs = parts.slice(2);
        for (const ref of refs) {
          const parsed = parsePoolReference(ctx, ref);
          if (typeof parsed === "string") {
            ctx.ui.notify(parsed, "error");
            return;
          }
        }
        const next = structuredClone(getConfig());
        next.pools = { ...(next.pools ?? {}), [profile]: refs };
        config = next;
        saveConfig(next);
        ctx.ui.notify(`已保存模型池 ${profile}：${refs.join(", ")}\n当前状态：\n${poolScheduler.describePools(ctx, next)}`, "info");
        return;
      }
      if (action === "pool-clear" && parts[1]) {
        const profile = parts[1];
        const next = structuredClone(getConfig());
        if (next.pools) {
          delete next.pools[profile];
          if (!Object.keys(next.pools).length) delete next.pools;
        }
        config = next;
        saveConfig(next);
        ctx.ui.notify(`已清除模型池 ${profile}，回退到 default / flash 配置。\n${poolScheduler.describePools(ctx, next)}`, "info");
        return;
      }
      ctx.ui.notify("用法：\n/orch 或 /orch on|off|status\n/orch pool <profile> <provider/id> [<provider/id>...]\n/orch pool-clear <profile>", "info");
    },
  });

  pi.registerCommand("orchestrator-settings", {
    description: "选择 Planner（主模型）、Flash（默认执行模型）及各自 thinking effort",
    handler: async (_args, ctx) => {
      await showSettingsDialog(ctx, getConfig(), (next) => {
        config = { ...next, ...(config?.pools ? { pools: config.pools } : {}) };
        saveConfig(config!);
        refreshUi(ctx);
      });
    },
  });

  pi.registerCommand("orchestrator-model", {
    description: "设置模型：/orchestrator-model <planner|flash> <provider/id> [effort]",
    handler: async (args, ctx) => {
      const [target, reference, effort] = args.trim().split(/\s+/);
      if ((target !== "planner" && target !== "flash") || !reference || !effort || !isThinkingLevel(effort)) {
        ctx.ui.notify("用法：/orchestrator-model <planner|flash> <provider/id> <effort>", "warning");
        return;
      }
      const parsed = parseModelKey(reference);
      if (!parsed) {
        ctx.ui.notify("模型必须使用 provider/id 格式", "error");
        return;
      }
      const model = ctx.modelRegistry.find(parsed.provider, parsed.model);
      if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) {
        ctx.ui.notify(`模型不可用或未认证：${reference}`, "error");
        return;
      }
      if (!supportedEfforts(model).includes(effort)) {
        ctx.ui.notify(`${reference} 不支持 effort=${effort}；可用：${supportedEfforts(model).join(", ")}`, "error");
        return;
      }
      const next = structuredClone(getConfig());
      next[target] = { provider: model.provider, model: model.id, effort: resolveEffort(model, effort) };
      config = next;
      saveConfig(next);
      refreshUi(ctx);
      ctx.ui.notify(`已保存配置\n${formatSettings(next)}`, "info");
    },
  });

  pi.registerCommand("orchestrator", {
    description: "Orchestrator 状态/开关别名：/orchestrator [status|on|off]",
    handler: async (args, ctx) => {
      const command = args.trim().toLowerCase();
      if (!command || command === "status") showOrchStatus(ctx);
      else if (command === "on") setEnabled(true, ctx);
      else if (command === "off") setEnabled(false, ctx);
      else ctx.ui.notify("可用：/orch status、/orch on、/orch off、/orch pool <profile> ...", "info");
    },
  });

  function setEnabled(nextEnabled: boolean, ctx: ExtensionContext): void {
    enabledOverride = nextEnabled;
    pi.appendEntry(ORCH_MODE_ENTRY, { enabled: nextEnabled });
    activeExecutors.clear();
    ensureTools(ctx);
    refreshUi(ctx);
    ctx.ui.notify(nextEnabled
      ? "Orchestrator 已开启：高模前台只读调研与对话，确认后通过 delegate_execution / delegate_parallel 派工给 Executor。"
      : "Orchestrator 已关闭：恢复原始工具集。", "info");
  }

  function showOrchStatus(ctx: ExtensionContext): void {
    const settings = pi.getSettings() as { cacheWarming?: string };
    const lines = [
      `Orchestrator 模式：${isEnabled(ctx) ? "开启" : "关闭"}（当前前台模型：${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "未选择"}）`,
      formatSettings(getConfig()),
      "Executor 模型池（Round-Robin 轮询 + 限流自动切槽重试）：",
      poolScheduler.describePools(ctx, getConfig()),
      `当前运行中 Executor：${activeExecutors.size}`,
      `Cache warming 全局设置：${settings.cacheWarming ?? "idle（默认）"}${settings.cacheWarming && settings.cacheWarming !== "idle" ? "（提示：建议全局 settings.json 设为 idle 才能在 Executor 运行期间保活缓存）" : ""}`,
    ];
    ctx.ui.notify(lines.join("\n"), "info");
  }

  function restoreModeOverride(ctx: ExtensionContext): void {
    enabledOverride = undefined;
    const entries = ctx.sessionManager.getBranch();
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i] as { type?: string; customType?: string; data?: { enabled?: boolean } } | undefined;
      if (entry?.type === "custom" && entry.customType === ORCH_MODE_ENTRY && typeof entry.data?.enabled === "boolean") {
        enabledOverride = entry.data.enabled;
        return;
      }
    }
  }

  function parsePoolReference(ctx: ExtensionContext, ref: string): { label: string } | string {
    const cleaned = ref.includes(":") ? ref.slice(0, ref.lastIndexOf(":")) : ref;
    const parsed = parseModelKey(cleaned);
    if (!parsed) return `无效的模型引用 ${ref}，请使用 provider/id（可带 :effort）`;
    const model = ctx.modelRegistry.find(parsed.provider, parsed.model);
    if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) return `模型不存在或未认证：${ref}`;
    return { label: `${parsed.provider}/${parsed.model}` };
  }

  function resolveCompactionModel(ctx: ExtensionContext): Model<any> | undefined {
    if (ctx.model && ctx.model.provider !== "orchestrator") return ctx.model;
    const planner = getConfig().planner;
    return ctx.modelRegistry.find(planner.provider, planner.model);
  }

  function applyCliModelOverrides(ctx: ExtensionContext): void {
    const next = structuredClone(getConfig());
    let changed = false;
    const plannerRef = pi.getFlag("orchestrator-planner");
    const flashRef = pi.getFlag("orchestrator-flash");
    const plannerEffort = pi.getFlag("orchestrator-planner-effort");
    const flashEffort = pi.getFlag("orchestrator-flash-effort");
    if (typeof plannerRef === "string") {
      next.planner = applyRoleOverride(ctx, next.planner, plannerRef, typeof plannerEffort === "string" ? plannerEffort : undefined);
      changed = true;
    }
    if (typeof flashRef === "string") {
      next.flash = applyRoleOverride(ctx, next.flash, flashRef, typeof flashEffort === "string" ? flashEffort : undefined);
      changed = true;
    }
    if (changed) config = next;
  }
}

function shortLabel(modelLabel: string): string {
  return modelLabel.split("/").slice(-1)[0] || modelLabel;
}

function createDefaultConfig(ctx: ExtensionContext, settings: ReturnType<ExtensionAPI["getSettings"]>): OrchestratorConfig {
  const available = ctx.modelRegistry.getAvailable().filter((model) =>
    (model.type === undefined || model.type === "chat") && model.provider !== "orchestrator"
  );
  if (!available.length) throw new Error("没有找到已认证的可用模型，请先配置模型认证");

  const current = ctx.model && ctx.model.provider !== "orchestrator" ? ctx.model : undefined;
  const fromSettings = settings.defaultProvider && settings.defaultModel
    ? ctx.modelRegistry.find(settings.defaultProvider, settings.defaultModel)
    : undefined;
  const planner = current ?? fromSettings ?? available.find((model) => model.id.includes("k3.1-pro")) ?? available[0];
  if (!planner) throw new Error("无法确定默认 Planner 模型");
  const flash = available.find((model) => model.id.toLowerCase().includes("flash")) ?? planner;
  return {
    planner: { provider: planner.provider, model: planner.id, effort: resolveEffort(planner, "high") },
    flash: { provider: flash.provider, model: flash.id, effort: resolveEffort(flash, "medium") },
  };
}

function applyRoleOverride(
  ctx: ExtensionContext,
  current: OrchestratorConfig["planner"],
  reference: string,
  effort: string | undefined,
): OrchestratorConfig["planner"] {
  const parsed = parseModelKey(reference);
  if (!parsed) throw new Error(`Orchestrator 模型参数必须是 provider/id：${reference}`);
  const model = ctx.modelRegistry.find(parsed.provider, parsed.model) as Model<any> | undefined;
  if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`模型不存在或未认证：${reference}`);
  if (effort && !isThinkingLevel(effort)) throw new Error(`未知 thinking effort：${effort}`);
  if (effort && isThinkingLevel(effort) && !supportedEfforts(model).includes(effort as OrchestratorConfig["planner"]["effort"])) {
    throw new Error(`${reference} 不支持 effort=${effort}`);
  }
  return { provider: model.provider, model: model.id, effort: effort ? effort as OrchestratorConfig["planner"]["effort"] : current.effort };
}

export function describeConfiguration(config: OrchestratorConfig): string {
  return `planner=${modelKey(config.planner)}:${config.planner.effort} flash=${modelKey(config.flash)}:${config.flash.effort}`;
}
