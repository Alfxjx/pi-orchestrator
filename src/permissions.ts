import { DELEGATE_EXECUTION_TOOL, DELEGATE_PARALLEL_TOOL, EXECUTOR_TOOL_NAMES } from "./executor.js";

const WRITE_OR_TOOL_BLACKLIST = new Set([
  "edit", "write", "powershell",
  ...EXECUTOR_TOOL_NAMES,
  "orchestrator_explore", "orchestrator_execute", "orchestrator_read_only_command",
]);

export function mainActiveToolsFor(baseTools: readonly string[]): string[] {
  const base = baseTools.filter((name) => !WRITE_OR_TOOL_BLACKLIST.has(name));
  return [...new Set([...base, DELEGATE_EXECUTION_TOOL, DELEGATE_PARALLEL_TOOL])];
}

interface Token {
  text: string;
  op: boolean;
}


const SEGMENT_OPS = new Set([";", "&", "&&", "||", "|", "\n", "(", ")"]);

const WRITE_COMMANDS = new Set([
  "rm", "rmdir", "mv", "cp", "touch", "mkdir", "mkfifo", "chmod", "chown", "chgrp", "ln",
  "tee", "dd", "truncate", "shred", "mkfs", "install", "patch", "rsync",
  "kill", "killall", "pkill", "systemctl", "service", "launchctl",
  "brew", "apt", "apt-get", "yum", "dnf", "pip", "pip3",
]);

const GIT_WRITE_SUBCOMMANDS = new Set([
  "commit", "checkout", "switch", "reset", "restore", "clean", "merge", "rebase",
  "cherry-pick", "revert", "apply", "am", "push", "pull", "fetch", "stash",
  "add", "stage", "tag", "worktree", "submodule", "update-ref", "gc", "prune",
  "branch", "config",
]);

const PKG_WRITE_SUBCOMMANDS = new Set([
  "install", "i", "ci", "add", "remove", "uninstall", "rm", "update", "upgrade", "link", "unlink", "publish",
]);

export function checkBashReadOnly(command: string): { ok: boolean; reason?: string } {
  const tokens = tokenizeShell(command);
  const segments: Token[][] = [[]];
  for (const token of tokens) {
    if (token.op && SEGMENT_OPS.has(token.text)) segments.push([]);
    else segments[segments.length - 1]!.push(token);
  }

  for (const segment of segments) {
    if (!segment.length) continue;
    const redirectProblem = checkRedirects(segment);
    if (redirectProblem) return { ok: false, reason: redirectProblem };

    const words = segment.filter((t) => !t.op).map((t) => t.text).filter(Boolean);
    let index = 0;
    while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) index++;
    while (index < words.length && ["command", "exec", "nohup", "time", "env"].includes(words[index]!) ) {
      index++;
      while (index < words.length && words[index]!.includes("=")) index++;
    }
    if (words[index] === "sudo") {
      return { ok: false, reason: "前台只读 bash 不允许 sudo 提权命令。如需执行有副作用的命令，请委派 Executor。" };
    }
    if (index >= words.length) continue;

    const rawName = words[index]!.replace(/^.*\//, "");
    const args = words.slice(index + 1);

    if (WRITE_COMMANDS.has(rawName)) {
      if (rawName === "install" && args.includes("--help")) continue;
      return { ok: false, reason: `前台 bash 只允许只读调研命令，检测到写/变更命令 ${rawName}。请通过 ${DELEGATE_EXECUTION_TOOL} 交给 Executor 执行。` };
    }
    if (rawName === "git") {
      const sub = args.find((a) => !a.startsWith("-"));
      if (sub && GIT_WRITE_SUBCOMMANDS.has(sub)) {
        return { ok: false, reason: `前台 bash 不允许 git 写操作 git ${sub}（branch 参数变更也不允许）。请使用只读 git status/diff/log/show 查询，修改委派 Executor。` };
      }
      if (sub === "branch" && args.some((a) => /^-[dDmMcC]$/.test(a))) {
        return { ok: false, reason: "前台 bash 不允许修改或删除 git 分支。" };
      }
    }
    if (rawName === "sed" && args.some((a) => a.startsWith("-") && a.includes("i") && !a.startsWith("--"))) {
      return { ok: false, reason: "前台 bash 不允许 sed -i 原地修改文件，请委派 Executor。" };
    }
    if (rawName === "perl" && args.some((a) => a.startsWith("-") && a.includes("i"))) {
      return { ok: false, reason: "前台 bash 不允许 perl -i 原地修改文件，请委派 Executor。" };
    }
    if (["npm", "pnpm", "yarn", "bun"].includes(rawName)) {
      const sub = args[0];
      if (sub && PKG_WRITE_SUBCOMMANDS.has(sub)) {
        return { ok: false, reason: `前台 bash 不允许包管理写操作 ${rawName} ${sub}（装包/改依赖请委派 Executor）。` };
      }
    }
    if (rawName === "tsc" && !args.includes("--noEmit")) {
      return { ok: false, reason: "tsc 不带 --noEmit 会产生编译产物，请委派 Executor 运行构建，或改用 tsc --noEmit。" };
    }
    if (["python", "python3", "node", "ruby"].includes(rawName) && args.some((a) => /^-[ec]$/.test(a))) {
      return { ok: false, reason: `前台 bash 不允许用 ${rawName} 执行任意脚本（可能写文件或产生副作用），请委派 Executor。` };
    }
  }

  return { ok: true };
}

function checkRedirects(segment: Token[]): string | undefined {
  const fdTargets = new Set(["1", "2"]);
  for (let i = 0; i < segment.length; i++) {
    const token = segment[i]!;
    if (token.op && (token.text === ">" || token.text === ">>" || token.text === ">&")) {
      const next = segment[i + 1];
      const nextText = next?.text ?? "";
      if (next && !next.op && (fdTargets.has(nextText) || (token.text === ">&" && /^[0-9]+$/.test(nextText)))) {
        i += 1;
        continue;
      }
      if (next && nextText === "/dev/null") {
        i += 1;
        continue;
      }
      return "前台 bash 只允许只读命令，不允许使用 > / >> 重定向写文件。需要修改文件请委派 Executor。";
    }
  }
  return undefined;
}

function tokenizeShell(command: string): Token[] {
  const tokens: Token[] = [];
  let current = "";
  let hasWord = false;

  const flushWord = () => {
    if (hasWord || current) {
      tokens.push({ text: current, op: false });
      current = "";
      hasWord = false;
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === " " || ch === "\t") {
      flushWord();
      continue;
    }
    if (ch === "\n") {
      flushWord();
      tokens.push({ text: "\n", op: true });
      continue;
    }
    if (ch === "\\") {
      const next = command[++i];
      if (next !== undefined) {
        current += next;
        hasWord = true;
      }
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < command.length && command[i] !== "'") current += command[i++];
      hasWord = true;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "\\" && (command[i + 1] === '"' || command[i + 1] === "\\")) i++;
        current += command[i++];
      }
      hasWord = true;
      continue;
    }
    if (";&|()<>".includes(ch)) {
      flushWord();
      let op = ch;
      const next = command[i + 1];
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|") || (ch === ">" && next === ">") || (ch === ">" && next === "&")) {
        op += next;
        i++;
      }
      tokens.push({ text: op, op: true });
      continue;
    }
    current += ch;
    hasWord = true;
  }
  flushWord();
  return tokens;
}
