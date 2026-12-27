import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import type { OrchestratorConfig } from "./config.js";
import { collectWorkspaceDiff, isGitWorkspace, takeWorkspaceSnapshot } from "./diff.js";
import {
  DELEGATE_EXECUTION_TOOL,
  DELEGATE_PARALLEL_TOOL,
  executePooledTask,
  type DelegateTaskResult,
} from "./executor.js";
import { mapWithConcurrencyLimit, PathLockManager } from "./locks.js";
import type { ExecutorPoolScheduler } from "./pool.js";

const MAX_PARALLEL_TASKS = 8;
const MAX_PARALLEL_CONCURRENCY = 3;

const ProfileParam = Type.Optional(Type.String({
  description: "模型池名称，默认 default；也可传已配置的 frontend、backend 等专长池，未配置时自动回退 default 池",
}));
const FilesParam = Type.Optional(Type.Array(Type.String(), {
  description: "本任务预计修改的目标文件或目录（相对当前目录路径），用于并发路径锁。不声明将默认锁定整个工作区串行执行",
}));

const TaskItemSchema = Type.Object({
  task: Type.String({ description: "具体执行目标与要求" }),
  files: FilesParam,
  profile: ProfileParam,
  context: Type.Optional(Type.String({ description: "实现思路、已确认方案、相关代码结论与约束背景" })),
  verification: Type.Optional(Type.String({ description: "要求 Executor 运行的测试/构建验收命令与标准" })),
});

export interface DelegateDetails {
  mode: "single" | "parallel";
  pool?: string;
  results: DelegateTaskResult[];
  diff?: string;
  vcs?: "git" | "snapshot";
}

export interface ToolsDeps {
  getConfig(): OrchestratorConfig;
  poolScheduler: ExecutorPoolScheduler;
  pathLocks: PathLockManager;
  setActiveModel(toolCallId: string, model: string | undefined): void;
}

export function registerOrchestratorTools(pi: ExtensionAPI, deps: ToolsDeps): void {
  pi.registerTool({
    name: DELEGATE_EXECUTION_TOOL,
    label: "Delegate execution",
    description: [
      "Delegate a concrete coding / file-edit / command-execution task to a stateless background Executor subprocess with full read/write/edit/bash tools.",
      "Include your reasoning/approach in context, target paths in files (for path-lock concurrency), and acceptance commands in verification.",
      "Returns the Executor report plus the real workspace diff (Git diff or snapshot diff, capped around 12KB) for your review.",
    ].join(" "),
    parameters: Type.Object({
      task: Type.String({ description: "明确、具体的执行任务" }),
      files: FilesParam,
      profile: ProfileParam,
      context: Type.Optional(Type.String({ description: "思路、目标文件说明、已和用户确认的边界方案与关键代码背景" })),
      verification: Type.Optional(Type.String({ description: "验收测试/构建命令或检查标准" })),
    }),
    defaultActive: false,
    executionMode: "parallel",
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      deps.setActiveModel(toolCallId, "准备中…");
      try {
        const result = await runSingleTask(
          deps,
          { ...params, profile: params.profile ?? "default" },
          toolCallId,
          ctx,
          signal,
          (partial) => {
            deps.setActiveModel(toolCallId, partial.model);
            onUpdate?.({
              content: [{ type: "text", text: partial.output || `Executor 运行中（${partial.model}）…` }],
              details: { mode: "single", pool: partial.pool, results: [partial] } satisfies DelegateDetails,
            });
          },
        );
        const isError = result.results.some((r) => r.status !== "completed");
        return {
          content: [{ type: "text", text: formatSingleForLead(result) }],
          details: result,
          isError,
        };
      } finally {
        deps.setActiveModel(toolCallId, undefined);
      }
    },
    renderCall(args, theme) {
      const files = args.files?.length ? ` · ${args.files.length} 个路径` : "";
      const preview = args.task.length > 110 ? `${args.task.slice(0, 109)}…` : args.task;
      return new Text(`${theme.fg("toolTitle", theme.bold("Executor "))}${theme.fg("accent", preview)}${theme.fg("muted", files)}`, 0, 0);
    },
    renderResult(result, options, theme) {
      return renderDelegateResult(result.details, options.expanded, theme);
    },
  });

  pi.registerTool({
    name: DELEGATE_PARALLEL_TOOL,
    label: "Delegate parallel executions",
    description: [
      "Delegate multiple mutually independent coding tasks in one wave to concurrent Executor subprocesses.",
      "Only put tasks without upstream/downstream dependencies in the same wave (max 2-3 recommended).",
      "Path locks serialize tasks whose declared files overlap, and build/test commands share a cross-process mutex.",
      "Returns each Executor report plus one combined real workspace diff (capped around 12KB) for your review.",
    ].join(" "),
    parameters: Type.Object({
      tasks: Type.Array(TaskItemSchema, { description: `同一波互不依赖的任务列表（1-${MAX_PARALLEL_TASKS} 个，建议 2-3 个）` }),
    }),
    defaultActive: false,
    executionMode: "parallel",
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const list = params.tasks.slice(0, MAX_PARALLEL_TASKS);
      if (!list.length) {
        return {
          content: [{ type: "text", text: "delegate_parallel 至少需要一个任务。" }],
          isError: true,
          details: { mode: "parallel", results: [] } satisfies DelegateDetails,
        };
      }

      deps.setActiveModel(toolCallId, `0/${list.length}`);
      try {
        const snapshot = isGitWorkspace(ctx.cwd) ? undefined : takeWorkspaceSnapshot(ctx.cwd, undefined);
        const results: DelegateTaskResult[] = list.map((item) => ({
          task: item.task,
          files: item.files ?? [],
          status: "pending",
          model: "",
          attempts: [],
          activities: [],
          output: "",
          usage: { input: 0, output: 0, cost: 0, turns: 0 },
        }));

        const emitParallel = () => {
          deps.setActiveModel(toolCallId, results.filter((r) => r.status === "running").map((r) => shortModel(r.model)).join(", ") || `排队中`);
          onUpdate?.({
            content: [{ type: "text", text: `并发进度：${results.filter((r) => r.status === "completed").length}/${results.length} 完成` }],
            details: { mode: "parallel", results: results.map(cloneTaskResult) } satisfies DelegateDetails,
          });
        };

        const finalResults = await mapWithConcurrencyLimit(list, MAX_PARALLEL_CONCURRENCY, async (item, index) => {
          results[index]!.status = "running";
          emitParallel();
          const single = await runSingleTask(
            deps,
            { ...item, profile: item.profile ?? "default" },
            `${toolCallId}-${index}`,
            ctx,
            signal,
            (partial) => {
              results[index] = partial;
              emitParallel();
            },
            false,
          );
          results[index] = single.results[0]!;
          emitParallel();
          return results[index]!;
        });

        const diff = await collectWorkspaceDiff(ctx.cwd, snapshot);
        const details: DelegateDetails = {
          mode: "parallel",
          results: finalResults,
          diff,
          vcs: isGitWorkspace(ctx.cwd) ? "git" : "snapshot",
        };
        return {
          content: [{ type: "text", text: formatParallelForLead(details) }],
          details,
          isError: finalResults.some((r) => r.status !== "completed"),
        };
      } finally {
        deps.setActiveModel(toolCallId, undefined);
      }
    },
    renderCall(args, theme) {
      const lines = [`${theme.fg("toolTitle", theme.bold(`并行 Executor (${args.tasks?.length ?? 0})`))}`];
      for (const item of (args.tasks ?? []).slice(0, 5)) {
        const preview = item.task.length > 90 ? `${item.task.slice(0, 89)}…` : item.task;
        lines.push(`  ${theme.fg("muted", "•")} ${theme.fg("accent", preview)}`);
      }
      if ((args.tasks?.length ?? 0) > 5) lines.push(theme.fg("muted", `  …共 ${args.tasks?.length} 个任务`));
      return new Text(lines.join("\n"), 0, 0);
    },
    renderResult(result, options, theme) {
      return renderDelegateResult(result.details, options.expanded, theme);
    },
  });
}

interface NormalizedTaskInput {
  task: string;
  files?: string[] | undefined;
  profile: string;
  context?: string | undefined;
  verification?: string | undefined;
}

async function runSingleTask(
  deps: ToolsDeps,
  input: NormalizedTaskInput,
  trackKey: string,
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  onPartial: (partial: DelegateTaskResult & { pool?: string }) => void,
  useInnerTrackKey = true,
): Promise<DelegateDetails> {
  const files = input.files ?? [];
  return deps.pathLocks.runWithLocks(files, ctx.cwd, async () => {
    const { name: poolName, slots } = deps.poolScheduler.resolvePool(ctx, deps.getConfig(), input.profile || "default");
    const startIndex = deps.poolScheduler.nextStartIndex(poolName, slots.length);
    const snapshot = isGitWorkspace(ctx.cwd) ? undefined : takeWorkspaceSnapshot(ctx.cwd, files);

    const prompt = buildExecutorPrompt(input, files);
    const final = await executePooledTask(
      {
        task: input.task,
        files,
        prompt,
        profile: poolName,
        slots,
        cwd: ctx.cwd,
        trustProject: ctx.isProjectTrusted(),
        signal,
        onUpdate: (partial) => {
          if (useInnerTrackKey) deps.setActiveModel(trackKey, partial.model);
          onPartial({ ...partial, pool: poolName });
        },
      },
      startIndex,
    );
    const diff = await collectWorkspaceDiff(ctx.cwd, snapshot);
    return {
      mode: "single",
      pool: poolName,
      results: [final],
      diff,
      vcs: isGitWorkspace(ctx.cwd) ? "git" : "snapshot",
    };
  });
}

function buildExecutorPrompt(input: NormalizedTaskInput, files: string[]): string {
  const sections = [`## 任务\n${input.task}`];
  if (files.length) sections.push(`## 目标文件/目录范围\n${files.join(", ")}`);
  if (input.context?.trim()) sections.push(`## 思路与背景\n${input.context.trim()}`);
  if (input.verification?.trim()) sections.push(`## 验收命令与标准\n${input.verification.trim()}`);
  return sections.join("\n\n");
}

function formatSingleForLead(details: DelegateDetails): string {
  const result = details.results[0]!;
  const sections = [
    formatTaskReportForLead(result),
    formatDiffForLead(details),
  ];
  return sections.join("\n\n---\n\n");
}

function formatParallelForLead(details: DelegateDetails): string {
  const sections = [
    `## 并发执行汇总（${details.results.filter((r) => r.status === "completed").length}/${details.results.length} 完成）`,
    ...details.results.map(formatTaskReportForLead),
    formatDiffForLead(details),
  ];
  return sections.join("\n\n");
}

function formatTaskReportForLead(result: DelegateTaskResult): string {
  const statusText = result.status === "completed" ? "完成" : result.status;
  const lines = [
    `### [${statusText}] ${result.task.slice(0, 120)}`,
    `执行模型：${result.model}${result.attempts.length > 1 ? `（切换尝试 ${result.attempts.map((a) => a.model).join(" → ")}）` : ""} · ${result.usage.turns} 轮`,
    result.output || "（无汇报）",
  ];
  return lines.join("\n\n");
}

function formatDiffForLead(details: DelegateDetails): string {
  const label = details.vcs === "snapshot" ? "非 Git 工作区快照对比 Diff" : "真实 Git Diff";
  const header = `## ${label}（供主模型核对验收，上限 12KB）`;
  const body = details.diff?.trim() || "（未获取到 Diff）";
  const tip = body.includes("已截断") ? "\n\n提示：Diff 已按上限截断，可用 read 或只读 git diff 进一步查看具体文件。" : "";
  return `${header}\n\n${body}${tip}`;
}

function cloneTaskResult(result: DelegateTaskResult): DelegateTaskResult {
  return structuredClone(result);
}

function shortModel(label: string): string {
  return label.split("/").slice(-1)[0] || label;
}

function renderDelegateResult(details: unknown, expanded: boolean, theme: Theme) {
  if (!isDelegateDetails(details)) return new Text("(running...)", 0, 0);
  const mdTheme = getMarkdownTheme();
  const tasks = details.results;
  const done = tasks.filter((t) => t.status === "completed").length;
  const running = tasks.some((t) => t.status === "running" || t.status === "pending");

  const icon = running ? theme.fg("warning", "⏳") : tasks.every((t) => t.status === "completed") ? theme.fg("success", "✓") : theme.fg("warning", "◐");
  const title = details.mode === "parallel" ? `并行 Executor (${done}/${tasks.length} 完成)` : "Executor";
  const header = `${icon} ${theme.fg("toolTitle", theme.bold(title))}`;

  const renderActivityLines = (t: DelegateTaskResult, limit: number): string[] => {
    const items = t.activities.slice(-limit);
    return items.map((a) => {
      const mark = a.isError ? theme.fg("error", "✗") : theme.fg("muted", "→");
      return `  ${mark} ${theme.fg("accent", a.name)} ${theme.fg("toolOutput", a.summary)}`;
    });
  };

  if (expanded) {
    const container = new Container();
    container.addChild(new Text(header, 0, 0));
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i]!;
      container.addChild(new Spacer(1));
      container.addChild(new Text(`${theme.fg("accent", `#${i + 1} ${t.status}`)} ${theme.fg("dim", t.model)}${theme.fg("muted", ` · ${t.usage.turns} 轮`)}`, 0, 0));
      container.addChild(new Text(theme.fg("dim", t.task), 0, 0));
      if (t.activities.length) {
        container.addChild(new Spacer(1));
        for (const line of renderActivityLines(t, 60)) container.addChild(new Text(line, 0, 0));
      }
      container.addChild(new Spacer(1));
      container.addChild(new Markdown(t.output || "(running...)", 0, 0, mdTheme));
    }
    if (details.diff) {
      container.addChild(new Spacer(1));
      container.addChild(new Text(theme.fg("toolTitle", theme.bold("─── 真实 Diff ───")), 0, 0));
      container.addChild(new Markdown(`\`\`\`text\n${details.diff.replace(/```/g, "\\`\\`\\`")}\n\`\`\``, 0, 0, mdTheme));
    }
    return container;
  }

  const lines: string[] = [header];
  const perTaskActivities = tasks.length > 1 ? 4 : 10;
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i]!;
    const taskIcon = t.status === "completed" ? "✓" : t.status === "running" ? "⏳" : t.status === "pending" ? "…" : "✗";
    lines.push(`${taskIcon} ${theme.fg("accent", shortModel(t.model || "排队中"))}${theme.fg("muted", ` · ${t.usage.turns} 轮`)}`);
    if (tasks.length > 1) {
      lines.push(`  ${theme.fg("dim", t.task.slice(0, 100))}`);
    }
    lines.push(...renderActivityLines(t, perTaskActivities));
    if (t.output) {
      const outLines = t.output.split("\n").filter((l) => l.trim());
      const limit = tasks.length > 1 ? 4 : 12;
      lines.push(...outLines.slice(0, limit).map((l) => `  ${theme.fg("toolOutput", l)}`));
      if (outLines.length > limit) lines.push(theme.fg("muted", `  …（共 ${outLines.length} 行，Ctrl+O 展开完整汇报与 Diff）`));
    }
  }
  if (details.diff) {
    const statMatch = details.diff.match(/### (?:git diff --stat|非 Git 工作区变更清单[^\n]*)\n([\s\S]*?)(?:\n\n|$)/);
    const statSummary = statMatch?.[1]?.split("\n").filter(Boolean).slice(0, 6).join(" | ") || "已生成 Diff";
    lines.push(theme.fg("success", `Diff 已回传给主模型：${statSummary}`));
  }
  return new Text(lines.join("\n"), 0, 0);
}

function isDelegateDetails(value: unknown): value is DelegateDetails {
  if (!value || typeof value !== "object") return false;
  const d = value as Partial<DelegateDetails>;
  return (d.mode === "single" || d.mode === "parallel") && Array.isArray(d.results);
}
