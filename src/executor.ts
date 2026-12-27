import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Message } from "@earendil-works/pi-ai";
import type { PoolSlot } from "./pool.js";

export const DELEGATE_EXECUTION_TOOL = "delegate_execution";
export const DELEGATE_PARALLEL_TOOL = "delegate_parallel";
export const EXECUTOR_TOOL_NAMES = [DELEGATE_EXECUTION_TOOL, DELEGATE_PARALLEL_TOOL] as const;

const CHILD_HOOKS_PATH = fileURLToPath(new URL("./executor-hooks.js", import.meta.url));
const EXECUTOR_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"];

export const EXECUTOR_SYSTEM_PROMPT = `你是一个后台执行代理（Executor），由前台主模型委派在当前工作区完成一项具体的编码任务。
- 你拥有完整的 read / write / edit / bash / grep / find / ls 工具。请直接读取相关代码、实施修改并实际运行验证命令，不要只给建议。
- 修改要聚焦任务目标、遵循项目现有代码风格与约定，不做无关重构。除任务明确要求外，不要执行 git commit / push / reset / checkout 等版本控制写操作。
- 其他并行任务可能也在同一工作区修改不同模块；只改属于你任务范围的文件，不要覆盖或回滚他人刚写入的改动。构建/测试命令会自动与其他并行任务互斥串行执行，正常调用 bash 运行即可。
- 完成实现后必须执行委派指定的验收/测试命令（若未指定则选择合适的现有测试或类型检查命令）；普通失败先自行修复并复验。
- 如果工作区是 TFVC 且遇到文件只读导致无法写入，先对对应文件执行 tf checkout 再修改。
- 完成后最后一条回复请用简洁中文汇报：1) 状态（完成/部分完成/受阻）；2) 主要改动；3) 修改文件列表；4) 运行的验证命令与结果（含关键报错摘要）；5) 遗留问题或需要主模型决策的事项。不要在回复里粘贴超长完整 diff（主模型会单独获取真实 diff）。`;

export interface ExecutorActivity {
  name: string;
  summary: string;
  isError?: boolean;
}

export interface ExecutorAttempt {
  model: string;
  status: "running" | "completed" | "failed" | "aborted";
  error?: string;
}

export interface DelegateTaskResult {
  task: string;
  files: string[];
  status: "pending" | "running" | "completed" | "failed" | "aborted";
  model: string;
  attempts: ExecutorAttempt[];
  activities: ExecutorActivity[];
  output: string;
  errorMessage?: string;
  rateLimited?: boolean;
  durationMs?: number;
  usage: { input: number; output: number; cost: number; turns: number };
}

export interface PooledTaskRequest {
  task: string;
  files: string[];
  prompt: string;
  profile: string;
  slots: readonly PoolSlot[];
  cwd: string;
  trustProject: boolean;
  signal: AbortSignal | undefined;
  onUpdate?: (partial: DelegateTaskResult) => void;
}

export async function executePooledTask(
  request: PooledTaskRequest,
  startIndex: number,
): Promise<DelegateTaskResult> {
  const { slots } = request;
  if (!slots.length) throw new Error(`Executor 模型池 "${request.profile}" 为空`);
  const attempts: ExecutorAttempt[] = [];
  let latestTask: DelegateTaskResult | undefined;

  const buildSnapshot = (): DelegateTaskResult => {
    const current = latestTask;
    return {
      task: request.task,
      files: [...request.files],
      status: current?.status ?? "running",
      model: current?.model ?? slots[(startIndex + attempts.length - 1) % slots.length]?.label ?? "",
      attempts: attempts.map((a) => ({ ...a })),
      activities: current?.activities.map((a) => ({ ...a })) ?? [],
      output: current?.output ?? "",
      ...(current?.errorMessage ? { errorMessage: current.errorMessage } : {}),
      ...(current?.rateLimited !== undefined ? { rateLimited: current.rateLimited } : {}),
      ...(current?.durationMs !== undefined ? { durationMs: current.durationMs } : {}),
      usage: current?.usage ? { ...current.usage } : { input: 0, output: 0, cost: 0, turns: 0 },
    };
  };

  for (let i = 0; i < slots.length; i++) {
    const slot = slots[(startIndex + i) % slots.length]!;
    const attemptRecord: ExecutorAttempt = { model: slot.label, status: "running" };
    attempts.push(attemptRecord);
    latestTask = undefined;

    request.onUpdate?.(buildSnapshot());

    const result = await runSubprocessExecutor({
      slot,
      task: request.task,
      files: request.files,
      prompt: request.prompt,
      cwd: request.cwd,
      trustProject: request.trustProject,
      signal: request.signal,
      onUpdate: (partial) => {
        latestTask = partial;
        request.onUpdate?.(buildSnapshot());
      },
    });
    latestTask = result;

    attemptRecord.status = result.status === "completed" ? "completed" : result.status === "aborted" ? "aborted" : "failed";
    if (result.errorMessage) attemptRecord.error = result.errorMessage;

    const finalSnapshot = buildSnapshot();
    const shouldRetry = result.status === "failed" && result.rateLimited === true && i + 1 < slots.length;
    if (!shouldRetry) return finalSnapshot;
  }

  return buildSnapshot();
}

interface ProcessOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: Error;
}

async function runSubprocessExecutor(options: {
  slot: PoolSlot;
  task: string;
  files: string[];
  prompt: string;
  cwd: string;
  trustProject: boolean;
  signal: AbortSignal | undefined;
  onUpdate: (result: DelegateTaskResult) => void;
}): Promise<DelegateTaskResult> {
  const args: string[] = [
    "--mode", "json",
    "-p",
    "--no-session",
    "--model", options.slot.label,
    "--thinking", options.slot.effort,
    "--tools", EXECUTOR_TOOLS.join(","),
    "--exclude-tools", `${DELEGATE_EXECUTION_TOOL},${DELEGATE_PARALLEL_TOOL}`,
    "-e", CHILD_HOOKS_PATH,
    "--append-system-prompt", EXECUTOR_SYSTEM_PROMPT,
  ];
  if (options.trustProject) args.push("--approve");

  const result: DelegateTaskResult = {
    task: options.task,
    files: [...options.files],
    status: "running",
    model: options.slot.label,
    attempts: [],
    activities: [],
    output: "",
    usage: { input: 0, output: 0, cost: 0, turns: 0 },
  };

  const messages: Message[] = [];
  let stdoutTail = "";
  let stderrText = "";
  const startedAt = Date.now();

  const emit = () => {
    result.durationMs = Date.now() - startedAt;
    options.onUpdate(structuredClone(result));
  };

  const processLine = (line: string) => {
    if (!line.trim()) return;
    let event: { type?: string; message?: Message };
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type !== "message_end" || !event.message) return;
    const message = event.message;
    if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return;
    messages.push(message);
    if (message.role === "assistant") {
      result.usage.turns += 1;
      result.usage.input += message.usage.input;
      result.usage.output += message.usage.output;
      result.usage.cost += message.usage.cost.total;
      result.model = `${message.provider}/${message.model}`;
      const texts: string[] = [];
      for (const part of message.content) {
        if (part.type === "text") texts.push(part.text);
        else if (part.type === "toolCall") {
          result.activities.push({
            name: part.name,
            summary: summarizeToolArgs(part.name, part.arguments),
          });
        }
      }
      if (texts.length) result.output = texts.join("\n").trim();
      if (message.errorMessage) result.errorMessage = message.errorMessage;
    } else if (message.role === "toolResult" && message.isError) {
      for (let i = result.activities.length - 1; i >= 0; i--) {
        if (!result.activities[i]!.isError) {
          result.activities[i]!.isError = true;
          break;
        }
      }
    }
    emit();
  };

  const invocation = getPiInvocation([...args, "--", `Task: ${options.prompt}`]);

  const outcome = await new Promise<ProcessOutcome>((resolve) => {
    let settled = false;
    let closed = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let buffer = "";

    const finish = (out: ProcessOutcome) => {
      if (settled) return;
      settled = true;
      closed = true;
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abortProcess);
      resolve(out);
    };

    const abortProcess = () => {
      if (closed || proc.exitCode !== null || proc.signalCode !== null) return;
      if (!proc.kill("SIGTERM")) return;
      result.status = "aborted";
      killTimer = setTimeout(() => {
        if (!closed && proc.exitCode === null) proc.kill("SIGKILL");
      }, 5000);
    };

    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(invocation.command, invocation.args, {
        cwd: options.cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish({ code: null, signal: null, spawnError: error instanceof Error ? error : new Error(String(error)) });
      return;
    }

    proc.stdout?.on("data", (data: Buffer | string) => {
      const text = data.toString();
      stdoutTail = (stdoutTail + text).slice(-40_000);
      const lines = text.split("\n");
      lines[0] = buffer + lines[0];
      buffer = lines.pop() ?? "";
      for (const line of lines) processLine(line);
    });
    proc.stderr?.on("data", (data: Buffer | string) => {
      stderrText = (stderrText + data.toString()).slice(-40_000);
    });
    proc.on("close", (code, signal) => {
      if (buffer.trim()) processLine(buffer);
      finish({ code, signal });
    });
    proc.on("error", (error) => {
      finish({ code: null, signal: null, spawnError: error });
    });

    if (options.signal) {
      if (options.signal.aborted) abortProcess();
      else options.signal.addEventListener("abort", abortProcess, { once: true });
    }
  });

  result.durationMs = Date.now() - startedAt;

  const lastStopReason = findLastAssistantField(messages, (msg) => msg.stopReason);
  const lastErrorMessage = findLastAssistantField(messages, (msg) => msg.errorMessage) ?? result.errorMessage;

  if (outcome.spawnError) {
    result.status = "failed";
    result.errorMessage = `启动子进程失败：${outcome.spawnError.message}`;
  } else if (result.status !== "aborted") {
    if (options.signal?.aborted || lastStopReason === "aborted") {
      result.status = "aborted";
      result.errorMessage = "执行被用户中止";
    } else if (outcome.signal) {
      result.status = "failed";
      result.errorMessage = `子进程异常终止（signal ${outcome.signal}）`;
    } else if (outcome.code !== 0) {
      result.status = "failed";
      result.errorMessage = lastErrorMessage || `子进程退出码 ${outcome.code}`;
    } else if (lastStopReason === "error") {
      result.status = "failed";
      result.errorMessage = lastErrorMessage || "模型请求失败";
    } else {
      result.status = "completed";
    }
  }

  if (!result.output) {
    result.output = result.errorMessage || stderrText.trim() || "（Executor 无文本输出）";
  }
  result.rateLimited = result.status === "failed" && isRateLimitText(`${lastErrorMessage ?? ""}\n${stderrText}\n${stdoutTail}\n${result.output}`);

  emit();
  return result;
}

function findLastAssistantField<T>(messages: Message[], pick: (msg: Extract<Message, { role: "assistant" }>) => T | undefined): T | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "assistant") {
      const value = pick(msg);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function isRateLimitText(text: string): boolean {
  return /\b429\b|rate[\s_-]*limit|too\s+many\s+requests|quota\s+(?:exceeded|exhausted|limit)|insufficient_quota|usage\s+limit|rate_limit_error|限流|配额(?:耗尽|不足)/i.test(text);
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript =
    currentScript !== undefined &&
    (currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  const execName = path.basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  if (isGenericRuntime) return { command: process.execPath, args };
  return { command: "pi", args };
}

export function summarizeToolArgs(name: string, args: unknown): string {
  const record = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const raw = name === "bash"
    ? String(record.command ?? "...")
    : record.path ?? record.file_path
      ? String(record.path ?? record.file_path)
      : name === "grep"
        ? String(record.pattern ?? "")
        : JSON.stringify(record);
  const single = raw.replace(/\s+/g, " ").trim();
  return single.length > 90 ? `${single.slice(0, 89)}…` : single;
}
