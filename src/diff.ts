import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export const MAX_DIFF_CHARS = 12_000;

const IGNORED_DIRS = new Set([
  ".git", ".hg", ".svn", ".vs", ".idea", "bin", "obj", "node_modules",
  "dist", "out", "build", ".next", "target", ".gradle", "coverage",
]);
const MAX_SNAPSHOT_FILES = 5_000;
const MAX_SNAPSHOT_FILE_BYTES = 512 * 1024;
const MAX_TEXT_SNAPSHOT_BYTES = 128 * 1024;

interface SnapshotEntry {
  mtimeMs: number;
  size: number;
  content: string | null;
}

export interface WorkspaceSnapshot {
  scope: string[] | undefined;
  entries: Map<string, SnapshotEntry>;
}

export function isGitWorkspace(cwd: string): boolean {
  return fs.existsSync(path.join(cwd, ".git"));
}

export async function collectGitDiff(cwd: string): Promise<string> {
  const [status, stat, diff] = await Promise.all([
    runGit(cwd, ["status", "--short"]),
    runGit(cwd, ["diff", "--stat", "--no-ext-diff", "--no-textconv"]),
    runGit(cwd, ["diff", "--no-ext-diff", "--no-textconv"]),
  ]);

  const untracked = status.split("\n").filter((line) => line.startsWith("?? ")).map((line) => line.slice(3).trim());
  const parts = [
    `### git diff --stat\n${stat.trim() || "（无已跟踪文件 diff 统计）"}`,
    `### git diff（上限 ${MAX_DIFF_CHARS} 字符）\n${truncateMiddleOrTail(diff.trim() || "（无 git diff 输出）", MAX_DIFF_CHARS - 500)}`,
  ];
  if (untracked.length) {
    parts.push(`### 未跟踪新文件（不在 git diff 中，可 read 查看）\n${untracked.slice(0, 40).map((file) => `- ${file}`).join("\n")}${untracked.length > 40 ? `\n- …共 ${untracked.length} 个` : ""}`);
  }
  parts.push(`### git status --short\n${truncateMiddleOrTail(status.trim() || "（工作区干净）", 2000)}`);
  return parts.join("\n\n");
}

export function takeWorkspaceSnapshot(cwd: string, targetPaths?: readonly string[]): WorkspaceSnapshot {
  const scope = targetPaths?.length ? [...targetPaths] : undefined;
  const entries = new Map<string, SnapshotEntry>();
  const roots = scope?.length ? scope.map((item) => path.resolve(cwd, item)) : [cwd];
  const seen = new Set<string>();

  const visit = (absolute: string) => {
    if (entries.size >= MAX_SNAPSHOT_FILES) return;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absolute);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      if (IGNORED_DIRS.has(path.basename(absolute))) return;
      let names: string[] = [];
      try {
        names = fs.readdirSync(absolute);
      } catch {
        return;
      }
      names.sort();
      for (const name of names) visit(path.join(absolute, name));
      return;
    }
    if (!stat.isFile() || stat.size > MAX_SNAPSHOT_FILE_BYTES) return;
    const resolved = path.resolve(absolute);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    const relative = path.relative(cwd, resolved);
    let content: string | null = null;
    if (stat.size <= MAX_TEXT_SNAPSHOT_BYTES) {
      try {
        const text = fs.readFileSync(resolved, "utf8");
        if (!text.includes("\0")) content = text;
      } catch {
        content = null;
      }
    }
    entries.set(relative, { mtimeMs: stat.mtimeMs, size: stat.size, content });
  };

  for (const root of roots) visit(root);
  return { scope, entries };
}

export function collectSnapshotDiff(cwd: string, before: WorkspaceSnapshot): string {
  const after = takeWorkspaceSnapshot(cwd, before.scope);
  const allPaths = [...new Set([...before.entries.keys(), ...after.entries.keys()])].sort();
  const changes: Array<{ kind: "A" | "M" | "D"; rel: string; before?: SnapshotEntry; after?: SnapshotEntry }> = [];

  for (const rel of allPaths) {
    const prev = before.entries.get(rel);
    const next = after.entries.get(rel);
    if (!prev && next) changes.push({ kind: "A", rel, after: next });
    else if (prev && !next) changes.push({ kind: "D", rel, before: prev });
    else if (prev && next && (prev.mtimeMs !== next.mtimeMs || prev.content !== next.content)) {
      if (prev.content !== next.content) changes.push({ kind: "M", rel, before: prev, after: next });
    }
  }

  if (!changes.length) {
    return `### 非 Git 工作区快照对比\n本次执行未检测到受监控文件的文本变化（扫描 ${after.entries.size} 个文件，已排除构建产物目录）。请结合 Executor 汇报核实是否生成了二进制或超出快照范围的文件。`;
  }

  const header = `### 非 Git 工作区变更清单（共 ${changes.length} 个文件）\n${changes.map((item) => `- [${item.kind}] ${item.rel}`).join("\n")}`;
  const hunks: string[] = [];
  let remaining = MAX_DIFF_CHARS - header.length - 300;

  for (const change of changes) {
    if (remaining < 400) {
      hunks.push(`…其余 ${changes.length - hunks.length} 个文件变更片段省略，请用 read 查看。`);
      break;
    }
    let body = "";
    if (change.kind === "D") {
      body = `-（文件被删除，原大小 ${change.before?.size ?? 0} 字节）`;
    } else if (change.kind === "A") {
      const text = change.after?.content;
      body = text !== null && text !== undefined
        ? text.split("\n").slice(0, 60).map((line) => `+ ${line}`).join("\n")
        : "+（新文件，超过文本快照大小上限，请用 read 查看）";
    } else {
      body = formatCompactDiff(change.before?.content ?? null, change.after?.content ?? null);
    }
    const block = `#### [${change.kind}] ${change.rel}\n\`\`\`diff\n${truncateMiddleOrTail(body, Math.min(remaining, 4500))}\n\`\`\``;
    hunks.push(block);
    remaining -= block.length;
  }

  return [header, ...hunks].join("\n\n");
}

export async function collectWorkspaceDiff(cwd: string, snapshot: WorkspaceSnapshot | undefined): Promise<string> {
  if (isGitWorkspace(cwd)) return collectGitDiff(cwd);
  if (snapshot) return collectSnapshotDiff(cwd, snapshot);
  return takeSnapshotAndDiffEmpty(cwd);
}

function takeSnapshotAndDiffEmpty(cwd: string): string {
  return `非 Git 工作区：未提供前置快照，无法计算精确 diff。请用 read 直接检查相关文件。(${cwd})`;
}

function formatCompactDiff(before: string | null, after: string | null): string {
  if (before === null || after === null) {
    return after !== null
      ? after.split("\n").slice(0, 60).map((line) => `+ ${line}`).join("\n")
      : "（文件较大或为二进制内容，请用 read 查看）";
  }
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) suffix++;

  const ctxStart = Math.max(0, prefix - 3);
  const oldEnd = Math.min(oldLines.length, oldLines.length - suffix + 3);
  const newEnd = Math.min(newLines.length, newLines.length - suffix + 3);
  const out: string[] = [];
  for (let i = ctxStart; i < prefix; i++) out.push(`  ${oldLines[i]}`);
  for (let i = prefix; i < oldLines.length - suffix; i++) out.push(`- ${oldLines[i]}`);
  for (let i = prefix; i < newLines.length - suffix; i++) out.push(`+ ${newLines[i]}`);
  for (let i = oldLines.length - suffix; i < oldEnd; i++) out.push(`  ${oldLines[i]}`);
  if (out.length > 80) {
    return [...out.slice(0, 40), `  …（该文件变更共 ${out.length} 行，中间部分省略，请 read 查看）`, ...out.slice(-30)].join("\n");
  }
  void newEnd;
  return out.join("\n");
}

function truncateMiddleOrTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.75);
  return `${text.slice(0, head)}\n\n…（Diff 已截断，原始长度 ${text.length} 字符，请用 read 或只读 git diff 按需查看具体文件）\n\n${text.slice(-maxChars + head)}`;
}

function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        timeout: 15_000,
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) resolve(`${stdout}\n${stderr}`.trim());
        else resolve(stdout);
      },
    );
  });
}
