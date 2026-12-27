# pi-orchestrator

Pi Agent 的类 Antigravity **Orchestrator 模式**扩展：高推理主模型坐镇前台持续对话与验收，后台无状态快速模型子进程池（Executor）负责实际改代码和跑命令。支持原地并发（不用 git worktree，兼容 Git 与 TFVC 等非 Git 项目）、多订阅模型池轮询均摊与限流自动切槽重试。

核心目标：不损失主会话高模 Prompt Cache、脏日志完全隔离在子进程、自然对话确认开工、拿到真实 Diff 后由高模亲自核对验收。

## 核心交互流程

```text
用户 ◄────── 连续自然对话 ──────► 前台高模（当前会话主模型，全程不换模型）
                                    │ 1. 亲自用 read / 只读 bash 调研源码原文
                                    │ 2. 有歧义简短提问；对齐后简短确认边界并问“是否开始做”
                                    │    （默认不写正式 Plan 文档，不写计划文件到仓库）
                                    │ 3. 用户确认后打包 task/files/context/verification 派工
                                    ▼
                  ┌───────────────────────────────────┐
                  │ 无状态子进程 Executor（pi -p 独立进程）│
                  │ delegate_execution（单任务）          │
                  │ delegate_parallel（同波并发 2-3 个）  │
                  │ - 内存路径锁：files 重叠自动串行排队    │
                  │ - 跨进程构建/测试互斥锁串行执行         │
                  │ - 模型池 Round-Robin + 429 切槽重试    │
                  └───────────────────┬───────────────┘
                                      ▼
                    Executor 汇报 + 真实 Diff（截断 12KB）
                                      │
                                      ▼
                高模亲自核对 Diff 与测试结果 → 有问题自动派工返工
                                      │ 无误
                                      ▼
                                向用户简洁汇报
```

## 与旧版设计的关键区别

- **不引入专职 Explore 角色**：高模自己用 `read` / `grep` / `find` / `ls` / 只读 `bash` 看源码原文，避免弱模型二手摘要漏掉边界条件，也让读过的关键文件留在主会话前缀缓存里。
- **子进程 Executor**：每次派工拉起独立 `pi --mode json -p --no-session` 子进程（拥有完整 `read/write/edit/bash/grep/find/ls` 权限），执行结束后进程销毁，编译报错和试错日志不留在主会话。
- **确认在对话里完成**：没有审批弹窗和阶段状态机。简单改动高模先口头确认边界再执行；用户明确说“直接做”则直接执行。

## 构建与运行

环境：Node.js 22+、Pi 1.11.0 或兼容版本。

```bash
npm install
npm run build
```

### 方式一：在你当前的任意高模会话中用 `/orch` 开关（推荐）

直接以高模启动 Pi（主会话固定这个物理高模，Prompt Cache 最稳）：

```bash
pi -e /path/to/pi-orchestrator/dist/index.js --model kimi-coding/k3.1-pro
```

然后在会话里：

```text
/orch              " 开关切换 Orchestrator 模式（也可 /orch on、/orch off）
/orch status       " 查看当前开关、模型池与 cache warming 设置
```

开启后：
- 通过 `pi.setActiveTools` 收起前台的 `edit` / `write` / `powershell` 工具；
- 前台保留 `read` / `grep` / `find` / `ls` 与 `bash`（只读护栏）及 `delegate_execution`、`delegate_parallel`；
- 关闭 `/orch` 后恢复原始工具集。开关状态记录到会话条目，恢复会话或 `/tree` 导航时保持一致。

### 方式二：直接选择 `orchestrator/auto` 虚拟模型

```bash
pi -e . --model orchestrator/auto
```

`orchestrator/auto` 默认开启 Orchestrator 模式，并把主会话请求路由到配置的 `planner` 模型（兼容旧版启动习惯）。日常更推荐方式一让主会话直接固定在物理高模上。

## 模型配置与 Executor 模型池

### Planner / Flash 基础配置（向后兼容）

- `/orchestrator-settings`：依次选择 `planner` 和 `flash` 模型与 thinking effort。
- `/orchestrator-model <planner|flash> <provider/id> <effort>`：单独设置。
- 配置文件：`~/.pi/agent/orchestrator.json`。

### Executor 模型池（多订阅均摊 + 专长路由）

支持在 `orchestrator.json` 的 `pools` 字段中配置多个模型池，或用 `/orch pool` 命令修改：

```json
{
  "planner": { "provider": "kimi-coding", "model": "k3.1-pro", "effort": "high" },
  "flash": { "provider": "kimi-coding", "model": "k3.2-flash", "effort": "medium" },
  "pools": {
    "default": ["subA/k3.2-flash", "subB/k3.2-flash"],
    "frontend": ["subA/ui-flash"],
    "backend": ["subB/backend-flash"]
  }
}
```

命令行配置：

```text
/orch pool default subA/k3.2-flash subB/k3.2-flash
/orch pool frontend subA/ui-flash:low
/orch pool-clear frontend
```

池条目格式为 `provider/model-id`，可选追加 `:effort`（如 `:low`，不写则用 `flash` 的默认 effort）。规则：

- **Round-Robin 轮询**：`default`（及其他池）内的模型按轮询顺序分配任务，均摊多订阅额度并避开单账号 RPM 限流；`delegate_parallel` 同波任务自动分散到不同池槽位。
- **429 / 限流自动切槽重试**：子进程因限流/配额耗尽失败退出时，自动切到池内下一个未尝试的模型重试，对高模透明；用户中止或普通失败不盲目换模重试。
- **回退顺序**：`pools[profile]` 非空用它 → 否则回退 `pools.default` → 否则回退单个 `flash` 配置。配置的所有池模型必须已认证可用。
- 每次只传 `--exclude-tools delegate_execution,delegate_parallel` 给子进程，防止子进程递归派工。

## 权限与只读 bash 护栏

前台高模开启 Orchestrator 后：

- 工具声明层收起 `edit`、`write`、`powershell`（`tool_call` 也会二次拦截写工具）。
- `bash` 只读护栏（引号感知分词，不误伤 `grep "=>"`、`2>&1`、`> /dev/null` 等只读写法）：
  - 拦截 `>`、`>>`、`>& file` 等输出重定向写文件；
  - 拦截 `rm`、`mv`、`cp`、`mkdir`、`touch`、`chmod`、`tee`、`dd` 等文件变更命令；
  - 拦截 `sed -i`、`perl -i`；
  - 拦截 `git commit/checkout/switch/reset/restore/merge/rebase/push/pull/add/stash` 等 git 写子命令与分支删除/重命名；
  - 拦截 `npm/pnpm/yarn/bun install/add/remove` 等装包改依赖命令、不带 `--noEmit` 的 `tsc`、`python -c` / `node -e` 任意脚本执行以及 `sudo`。

子进程 Executor 拥有完整编码权限，通过扩展内置的子进程钩子扩展（`dist/executor-hooks.js`，仅子进程通过 `-e` 加载）执行跨进程构建锁。

## 原地并发与构建互斥（无 git worktree）

- **内存路径锁**：工具参数中的 `files`（目标文件或目录）用于路径锁。路径互不重叠的任务可真正并发；路径有交集（含父子目录包含关系）时自动降级串行排队。未声明 `files` 的任务默认锁定整个工作区。
- **跨进程构建/测试互斥锁**：不同子进程是独立 OS 进程，扩展在子进程中通过 `-e dist/executor-hooks.js` 注入 `tool_call` / `tool_execution_end` 钩子，用原子目录锁（`os.tmpdir()` 下按工作区哈希命名的锁目录，带超时与死进程/过期锁清理）对 `npm test`、`npm run build`、`dotnet build/test`、`pytest`、`vitest`、`tsc`、`make` 等构建/测试/装包类 bash 命令做跨进程串行互斥，避免抢占 `bin/obj`、编译缓存或端口。
- **波次派发**：系统提示词引导高模把有上下游依赖的改动分波执行，同波只放互不依赖的模块（`delegate_parallel` 内部并发上限 3）。

## Git / 非 Git（TFVC 等）双模式 Diff 验收与 12KB 控水

每次 Executor 执行后，扩展自动采集真实工作区变更附在工具结果里回传给高模核对：

- **Git 工作区**（检测到 `.git`）：运行 `git diff --stat`、`git diff`、`git status --short`，并单独列出未跟踪新文件（因为新文件不在 `git diff` 里，高模可 `read` 查看）。绝不自动执行 `git add`。
- **非 Git 工作区**（如 TFVC）：Executor 启动前在内存对目标文件（未指定 `files` 则扫描工作区，排除 `bin/`、`obj/`、`node_modules/`、`dist/` 等产物目录）记录 `mtime` 与轻量文本快照，结束后对比生成变更文件清单与精简 diff 片段。Executor 提示词注明：遇到 TFVC 服务器工作区只读文件先执行 `tf checkout`。
- **源头控水**：回传给高模的 Diff 总长上限 12,000 字符，超出部分截断并提示高模按需 `read` 或只读 `git diff` 查看。

## Prompt Cache 保活与 Compact 兜底

- **主会话前缀缓存稳定**：主会话固定高模模型，Orchestrator 提示词通过 `before_agent_start` 写入 `event.systemPromptOptions.sections["orchestrator"]`（不覆盖 `<mcp_servers>` 等内置分区，不按阶段改变工具列表）；派工只是在对话末尾追加 `toolCall` 和 `toolResult`。
- **执行期间缓存保活**：
  - 依赖 Pi 原生 `cacheWarming` 机制（`~/.pi/agent/settings.json` 全局默认 `"idle"`，空闲后最多保活 30 分钟，可在 TUI `/session` 查看 warming 状态）。
  - 扩展监听 `cache_warming_decision`：当后台还有 Executor 正在运行而默认决策为 `stop`（例如预计收益不足阈值）时，覆盖为 `action: "warm"` 强制保活主会话缓存。
  - 若 `/session` 显示 warming 未触发，检查模型是否在 `models.json` 声明了 prompt cache lifetime，以及全局 `cacheWarming` 是否为 `"idle"`。
- **Compact 共识保留**：由于脏日志都在子进程，主会话上下文增长很慢。扩展在 `session_before_compact` 中调用 Pi 内置 `compact()`，追加专门指令要求摘要优先保留已确认的需求边界与验收标准、架构决策及理由、关键代码结论（含 `path:line`）、已完成与待完成的 Executor 改动、待返工与待验证事项，并返回合法的 `{ compaction }` 结果（失败时自动回退默认压缩）。`sections["orchestrator"]` 的角色提示每轮注入，不会因压缩丢失。

## 开发与验证

```bash
npm run typecheck
npm run build
npm pack --dry-run
```

已在本机 Pi 1.11.0 上完成的验证：

- 单元断言：bash 只读护栏放行 `grep "=>"`/`2>&1`/`> /dev/null`/`git status` 等并拦截 `>`/`sed -i`/`git reset`/`npm install` 等；路径锁重叠串行与非重叠并发；构建锁命令识别；非 Git 快照 diff 正确识别修改/新增并忽略 `bin/`。
- 真实 Git 仓库两轮对话：`k3.1-pro` 高模先用只读 `bash` + `read` 亲自读代码，简短提议并询问“确认开工吗”（未改文件）；用户回复“可以，开始做吧”后调用 `delegate_execution`，拉起 `k3.2-flash` 独立子进程写入代码并运行 node 断言，回传真实 `git diff`（含 `+function cube`），高模随后亲自 `read` 和 `git diff` 核对并汇报。
- `delegate_parallel` 真实并发：两个独立任务并发由子进程完成并返回合并后的真实 Git Diff。
- 隔离 agent 目录真实 TUI：物理高模 `k3.1-pro` 会话中 `/orch on` 开启、`/orch pool` 保存模型池，执行工具卡片折叠/进度展示与状态栏 `Orch` 正常，无扩展报错，主会话模型始终为 `k3.1-pro`。
- 真实 `/compact`：自定义 `session_before_compact` 钩子成功生成带共识保留指令的压缩摘要。
