import type { Model, ModelThinkingLevel as ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { supportedEfforts } from "./config.js";
import { modelKey, type OrchestratorConfig, type RoleModelConfig } from "./config.js";

export function formatSettings(config: OrchestratorConfig): string {
  return `主模型 (Planner): ${modelKey(config.planner)} · effort=${config.planner.effort}\n快速模型 (Flash): ${modelKey(config.flash)} · effort=${config.flash.effort}`;
}

export async function showSettingsDialog(
  ctx: ExtensionContext,
  current: OrchestratorConfig,
  onSave: (config: OrchestratorConfig) => void,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify(formatSettings(current), "info");
    return;
  }
  const models = ctx.modelRegistry.getAvailable().filter((model) =>
    (model.type === undefined || model.type === "chat") && model.provider !== "orchestrator"
  );
  const planner = await pickRole(ctx, "Planner（主模型）", current.planner, models);
  if (!planner) return;
  const flash = await pickRole(ctx, "Flash（快速执行模型）", current.flash, models);
  if (!flash) return;
  const next = { planner, flash };
  onSave(next);
  ctx.ui.notify(`Orchestrator 配置已保存\n${formatSettings(next)}`, "info");
}

async function pickRole(
  ctx: ExtensionContext,
  label: string,
  current: RoleModelConfig,
  models: ReturnType<ExtensionContext["modelRegistry"]["getAvailable"]>,
): Promise<RoleModelConfig | undefined> {
  const labels = models.map((model) => {
    const key = `${model.provider}/${model.id}`;
    return `${key}${key === modelKey(current) ? "（当前）" : ""} — ${model.name}`;
  });
  const answer = await ctx.ui.select(`选择 ${label} 模型`, labels);
  if (!answer) return undefined;
  const chosen = models[labels.indexOf(answer)];
  if (!chosen) return undefined;

  const levels = getSupportedLevels(chosen);
  const preferred = chosen.provider === current.provider && chosen.id === current.model ? current.effort : undefined;
  const effortOptions = levels.map((level) => `${level}${level === preferred ? "（当前）" : ""}`);
  const effortAnswer = await ctx.ui.select(`选择 ${label} thinking effort`, effortOptions);
  if (!effortAnswer) return undefined;
  const effort = levels[effortOptions.indexOf(effortAnswer)] as ThinkingLevel | undefined;
  if (!effort) return undefined;
  return { provider: chosen.provider, model: chosen.id, effort };
}

function getSupportedLevels(model: Model<any>): ThinkingLevel[] {
  return supportedEfforts(model);
}
