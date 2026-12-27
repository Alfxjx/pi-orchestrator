import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BUILD_TEST_PATTERN = new RegExp([
  String.raw`\b(npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test\w*|build\w*|ci|install|i|pack|typecheck)\b`,
  String.raw`\b(tsc|vitest|jest|mocha|ava|playwright|cypress|pytest)\b`,
  String.raw`\b(dotnet\s+(?:build|test|restore|publish)|msbuild)\b`,
  String.raw`\b(cargo\s+(?:build|test|check)|go\s+(?:test|build)|mvn\w*|gradle\w*|make|ninja)\b`,
].join("|"), "i");

const MAX_LOCK_WAIT_MS = 15 * 60_000;
const STALE_LOCK_MS = 30 * 60_000;

export function isBuildOrTestCommand(command: string): boolean {
  return BUILD_TEST_PATTERN.test(command);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function tryRemoveStaleLock(lockDir: string): void {
  try {
    const stat = fs.statSync(lockDir);
    let pid: number | undefined;
    try {
      const owner = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")) as { pid?: number };
      if (typeof owner.pid === "number") pid = owner.pid;
    } catch {
      pid = undefined;
    }
    const expired = Date.now() - stat.mtimeMs > STALE_LOCK_MS;
    const orphaned = Date.now() - stat.mtimeMs > 10_000 && pid !== undefined && !isPidAlive(pid);
    if (expired || orphaned) {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  } catch {
    // Lock disappeared concurrently.
  }
}

async function acquireBuildLock(cwd: string): Promise<() => void> {
  const hash = createHash("sha1").update(cwd).digest("hex").slice(0, 12);
  const lockDir = path.join(os.tmpdir(), `pi-orchestrator-build-${hash}.lock`);
  const started = Date.now();

  while (true) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, time: Date.now() }));
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      tryRemoveStaleLock(lockDir);
    }

    if (Date.now() - started > MAX_LOCK_WAIT_MS) {
      throw new Error("等待构建/测试互斥锁超过 15 分钟，已放弃本次命令，请稍后重试。");
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

export default function executorBuildLockExtension(pi: ExtensionAPI): void {
  const held = new Map<string, () => void>();

  const releaseAll = () => {
    for (const release of held.values()) release();
    held.clear();
  };
  process.on("exit", releaseAll);

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash") return;
    const command = typeof event.input?.command === "string" ? event.input.command : "";
    if (!isBuildOrTestCommand(command)) return;
    if (held.has(event.toolCallId)) return;
    try {
      const release = await acquireBuildLock(ctx.cwd);
      held.set(event.toolCallId, release);
    } catch (error) {
      return {
        block: true,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  });

  pi.on("tool_execution_end", (event) => {
    const release = held.get(event.toolCallId);
    if (release) {
      held.delete(event.toolCallId);
      release();
    }
  });

  pi.on("session_shutdown", () => {
    releaseAll();
  });
}
