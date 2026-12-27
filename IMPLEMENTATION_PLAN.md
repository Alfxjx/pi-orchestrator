# Pi Orchestrator 实现计划

> **说明（当前状态）**：本文第 1–18 节记录的是第一版“固定阶段状态机 + 计划审批”的原始实现计划，仅作历史参考。
> 当前版本按《Pi Agent 类 Antigravity Orchestrator 模式架构设计笔记》落地为**前台高模 + 无状态子进程 Executor 池**架构，以 `README.md` 和 `src/` 实现为准：
> - `/orch` 在当前任意高模会话上开关模式（也兼容 `orchestrator/auto` 虚拟模型入口）；`setActiveTools` 隐藏前台写工具，`bash` 加只读护栏，系统提示注入 `systemPromptOptions.sections["orchestrator"]`。
> - 不设专职 Explore 角色，高模亲自用 `read` 和只读 `bash` 调研；口头确认边界后通过 `delegate_execution` / `delegate_parallel` 派工给独立 `pi --mode json -p` 子进程 Executor。
> - 多模型池 Round-Robin 轮询 + 限流自动切槽重试（`pools` 配置或 `/orch pool` 命令）。
> - 原地并发无 git worktree：内存路径锁 + 跨进程构建/测试互斥锁（子进程通过 `-e dist/executor-hooks.js` 加载锁钩子）。
> - 验收回传真实 Diff（Git `git diff` / 非 Git 内存快照对比，截断 12KB），高模亲自核对并自动返工；另有 `cache_warming_decision` 执行期强制保活与 `session_before_compact` 共识保留。

## 1. 目标

在 Pi Agent 中实现一个单会话、双模型、多阶段的 Orchestrator：

- 高级模型担任 Planner，负责初步拆解、计划完善、设计决策、进度核查和最终 Review。
- Flash 模型担任 Explorer 和 Worker，负责代码探索、实现、测试及明确问题的修复。
- Planner 全程严格只读。
- Explorer 全程严格只读，并为结论提供代码位置证据。
- 实施计划经过用户确认后才能修改代码。
- Worker 在里程碑、阻塞和计划偏离时主动提交详细进度。
- 接口异常、设计决策未定、连续验证失败时返回 Planner。
- 实现完成后必须由 Planner Review；局部问题交回 Worker 修复，方案问题进入重新规划。
- 会话恢复、分支和 compaction 后保留阶段、计划与执行状态。

核心流程：

```text
初步计划 → Flash 探索 → 完善计划 → 用户确认
                                      │
                                      ▼
                              Flash 实现与验证
                                      │
                    ┌─────────────────┼─────────────────┐
                    │                 │                 │
                里程碑汇报        异常／决策未定       实现完成
                    │                 │                 │
                    ▼                 ▼                 ▼
             Planner 进度核查     Planner 重新规划    Planner Review
                    │                 │                 │
                    └──── 继续执行 ◄───┘                 │
                                                          ├─ 通过 → 完成
                                                          ├─ 局部修复 → Worker
                                                          └─ 方案问题 → 重新规划
```

## 2. 推荐技术方案

采用独立的 Pi TypeScript 扩展，复用 Pi 的 Virtual Model 能力。

Virtual Model 负责在每次推理请求前选择物理模型；扩展的其余部分负责阶段状态机、角色提示词、工具权限、用户确认和进度展示。

不建议从多进程子代理开始。当前需求共享同一任务、计划和工作区，单会话路由更直接，也避免合并多个工作区的问题。

主要参考：

- [Pi Virtual Models 文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/virtual-models.md)
- [Pi `jev-router.ts` 示例](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/jev-router.ts)
- [Pi Extensions 文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)
- [Antigravity Orchestrator 行为说明](https://antigravity.google/docs/models/)

## 3. 阶段状态机

```typescript
type Phase =
  | "draft_plan"
  | "explore"
  | "refine_plan"
  | "awaiting_approval"
  | "execute"
  | "progress_review"
  | "replan"
  | "final_review"
  | "fix_review_issues"
  | "done";
```

| 阶段 | 模型 | 权限 | 退出条件 |
| --- | --- | --- | --- |
| `draft_plan` | Planner | 只读 | 提交初步拆解和探索目标 |
| `explore` | Flash Explorer | 只读 | 提交带证据的探索报告 |
| `refine_plan` | Planner | 只读 | 提交完整计划；必要时再探索一轮 |
| `awaiting_approval` | 无 | 无写操作 | 用户批准或要求修改 |
| `execute` | Flash Worker | 按 Pi 原权限执行 | 里程碑、阻塞、完成或重新规划 |
| `progress_review` | Planner | 只读 | 继续执行、要求用户决策或重新规划 |
| `replan` | Planner | 只读 | 修订计划；重大变化重新请用户确认 |
| `final_review` | Planner | 只读 | 通过、局部修复或重新规划 |
| `fix_review_issues` | Flash Worker | 按 Pi 原权限执行 | 修复完成后再次 Review |
| `done` | 无 | 无 | 新任务开始时重置 |

### 状态转换原则

- 新代码修改任务从 `draft_plan` 开始。
- `awaiting_approval` 必须停止自动执行，不能由模型自行越过。
- 用户在执行中发消息时，先进入 `progress_review`，由 Planner 结合原计划和用户新指令判断下一步。
- 接口行为与计划假设不符时立即进入 `replan`，不等待第二次失败。
- 出现原计划未覆盖的设计决策时立即进入 `replan`；涉及需求或产品选择时同时询问用户。
- 普通验证第一次失败由 Worker 修复，连续第二次失败进入 `replan`。
- Review 发现的局部实现问题进入 `fix_review_issues`，架构或方案问题进入 `replan`。
- 所有状态转换设置上限，达到上限后停止循环并请求用户决策。

## 4. 状态与数据模型

Virtual Model 的 router state 保存影响路由的权威状态；控制工具的结构化结果作为状态转换信号。UI 和进度面板只是状态投影，不另建一套相互竞争的阶段状态。

```typescript
interface OrchestratorState {
  phase: Phase;
  taskId: string;
  plan?: ImplementationPlan;
  activeStepId?: string;
  explorationRound: number;
  replanCount: number;
  consecutiveVerificationFailures: number;
  reviewRound: number;
  pendingReason?: string;
  planApproved: boolean;
}

interface ImplementationPlan {
  summary: string;
  assumptions: string[];
  steps: PlanStep[];
  verification: string[];
  replanTriggers: string[];
  openQuestions: string[];
  revision: number;
}

interface PlanStep {
  id: string;
  title: string;
  scope: string[];
  acceptance: string[];
  status: "pending" | "in_progress" | "completed" | "blocked";
}

interface ExplorationReport {
  findings: string[];
  evidence: Array<{ path: string; line?: number; note: string }>;
  interfaces: string[];
  unknowns: string[];
  suggestedVerification: string[];
}

interface ProgressReport {
  stepId: string;
  status: "in_progress" | "completed" | "blocked";
  completed: string;
  filesChanged: string[];
  verification: string[];
  problems: string[];
  planDeviation?: string;
  nextAction: string;
}
```

计划、探索报告和进度报告保存在 Pi 会话条目中。Router state 只保留路由所需字段和当前计划，避免把完整日志反复放入路由状态。

## 5. Virtual Model 路由

注册一个可选择的虚拟模型，例如：

```text
orchestrator/auto
```

提供 `/orchestrator-settings` 配置界面，支持分别选择：

- Planner 模型及 Planner thinking effort。
- Flash 模型及 Flash thinking effort；Explorer 和 Worker 共用这组执行模型配置。

配置界面从 `modelRegistry` 列出当前已认证、可用的模型，并根据物理模型支持范围校验 effort。Router 使用各角色配置的 effort，虚拟模型自身不再暴露第三套 effort。全局默认值可以持久化，当前会话可以覆盖。

路由规则：

| 请求情况 | 行为 |
| --- | --- |
| `draft_plan`、`refine_plan`、`progress_review`、`replan`、`final_review` | 使用 Planner |
| `explore`、`execute`、`fix_review_issues` | 使用 Flash |
| `direct`，例如 compaction 摘要 | 使用 Flash |
| `retry` | 保持失败请求的模型和阶段，避免重试引起额外状态转换 |
| 活跃任务中的用户 steering | 进入 `progress_review` |
| `done` 后的新任务 | 创建新的任务状态并进入 `draft_plan` |

每次切换模型都会产生上下文和提示缓存成本。探索报告、计划和进度报告应结构化且克制，完整命令输出只在需要时保留。

## 6. 角色提示词

每次请求根据当前阶段组装角色提示词。

### Planner

- 先形成初步假设，再明确 Explorer 需要验证的事实。
- 不修改文件，不运行具有写副作用的命令。
- 计划必须包含步骤、范围、验收方式、假设和重新规划条件。
- 区分事实、推测和待用户决策的问题。
- 进度核查时检查计划偏离、验证证据和下一步风险。
- Review 时对照用户需求、计划、diff 和测试证据，不直接接受 Worker 的完成声明。

### Flash Explorer

- 只读探索，不提前实现。
- 优先确认入口、调用链、接口形状、依赖和现有测试。
- 关键结论附 `path:line` 证据。
- 明确列出未能确认的接口和潜在设计分支。

### Flash Worker

- 只执行已批准计划中的步骤。
- 每完成一个计划步骤立即提交进度报告。
- 普通测试失败先做一次有依据的修复。
- 遇到接口异常、设计决策或计划偏离时停止自行决策并请求重新规划。
- 完成实现和验证后提交 Review，不自行宣布整个任务通过。

## 7. 控制工具

通过结构化工具驱动状态转换，避免仅依赖自然语言判断阶段。

| 工具 | 调用者 | 作用 |
| --- | --- | --- |
| `request_exploration` | Planner | 提交探索目标，进入 `explore` |
| `submit_exploration` | Explorer | 提交探索报告，进入 `refine_plan` |
| `submit_plan` | Planner | 提交计划，进入 `awaiting_approval` 并终止当前运行 |
| `report_progress` | Worker | 保存详细进度，进入 `progress_review` |
| `review_progress` | Planner | 决定继续、询问用户或重新规划 |
| `request_replan` | Worker / Planner | 记录原因和证据，进入 `replan` |
| `submit_for_review` | Worker | 提交实现和验证证据，进入 `final_review` |
| `submit_review` | Planner | 决定通过、局部修复或重新规划 |

工具需要校验调用者所在阶段。例如 Worker 不能调用 `submit_review` 批准自己的实现，Explorer 不能调用执行工具。

## 8. 用户确认计划

`submit_plan` 后展示完整计划，包括：

- 目标与需求理解。
- 探索确认的关键事实。
- 分步修改范围。
- 验证方式。
- 假设、风险和待确认问题。
- 重新规划条件。

推荐交互：

- `批准并执行`：进入 `execute`。
- `修改计划`：用户输入修改意见，返回 `refine_plan`。
- `取消任务`：保持只读并结束本次编排。

重新规划后，如果只调整实现细节且目标、公开接口和修改范围不变，可保留批准；如果需求、外部行为、依赖方案或修改范围发生实质变化，必须重新确认。

## 9. 权限控制

### Planner 与 Explorer

- 允许 `read`、`grep`、`glob` 等只读工具。
- 禁止 `edit`、`write` 和其他文件修改工具。
- 禁止任意 shell 命令，不直接开放普通 `bash`。
- 提供受控只读命令能力，覆盖 `git status`、`git diff`、`git show`、`git log`、`pwd` 和必要的目录查看。
- 只读命令通过固定可执行文件和参数白名单直接启动，不经过 shell，不允许管道、重定向或命令串联。
- 白名单之外确有必要的一次性只读命令，可以请求用户批准后执行。
- 构建、测试、格式化及可能写缓存的命令统一交给 Worker。
- 权限拦截在工具执行层完成，提示词只作为辅助约束。

完全取消命令能力会降低复杂仓库的探索和 Review 效率；受控只读命令用于补足 Git 历史、diff 和仓库结构信息，同时保持 Planner/Explorer 不能直接实施修改。

### Worker

- 继承 Pi 当前会话的工具权限、工作区限制和用户审批机制。
- Orchestrator 不扩大 Worker 原有权限。
- 重新规划或等待用户确认期间禁止继续执行写工具。

## 10. 进度汇报与核查

### 汇报时机

第一版采用确定性事件触发：

- 每个计划步骤完成。
- 计划步骤被阻塞。
- 实际实现与计划发生偏离。
- 验证失败。
- 用户中途发送消息。
- 提交最终 Review。

### 用户可见内容

每次汇报展示：

- 当前阶段和当前模型角色。
- 当前计划步骤。
- 本轮完成的实际改动。
- 修改文件列表。
- 已运行的验证及结果。
- 阻塞、风险和计划偏离。
- Planner 核查结论和下一步。

TUI 底部持续显示精简状态：

```text
Orchestrator · Worker · Step 2/5 · 正在验证 · 已重规划 1 次
```

详细报告保存在会话中，可通过命令查看，避免长报告反复占满终端。

### Planner 核查内容

- Worker 声明完成的步骤是否有工具结果和验证证据。
- 修改是否超出计划范围。
- 是否出现新的接口事实或设计分支。
- 继续执行、调整计划还是请求用户决策。

## 11. Review 与修复循环

Worker 提交 Review 时必须提供：

- 已完成的计划步骤。
- 修改文件和主要 diff 摘要。
- 构建、测试及其他验证结果。
- 未完成项和已知限制。

Planner Review 的结论限定为：

- `approve`：证据足够，任务完成。
- `request_fixes`：局部实现问题，列出具体修复项，进入 `fix_review_issues`。
- `request_replan`：方案或关键假设有问题，进入 `replan`。
- `ask_user`：存在需求或外部行为决策，暂停并询问用户。

Worker 修复后必须重新提交 Review。每轮 Review 都重新核对需求覆盖和验证证据。

## 12. 持久化、恢复与异常处理

- 阶段、计划版本、批准状态和各循环计数保存在会话状态中。
- 探索报告、进度报告和 Review 结论追加为会话条目。
- 恢复会话后，根据当前阶段继续；`awaiting_approval` 不得自动执行。
- Fork 和 `/tree` 导航沿用对应分支的 router state。
- Compaction 保留用户需求、已批准计划、当前步骤、关键探索证据和最近 Review 结论。
- 工具失败与模型请求失败分开计数；网络重试不增加验证失败次数。
- 达到探索、重规划或 Review 轮次上限时停止并请求用户处理。

## 13. 建议文件结构

```text
pi-orchestrator/
├── package.json
├── tsconfig.json
├── README.md
└── src/
    ├── index.ts          # 扩展注册与命令
    ├── router.ts         # Virtual Model 路由
    ├── state.ts          # 状态类型、初始值与转换
    ├── prompts.ts        # 各阶段角色提示词
    ├── tools.ts          # 结构化控制工具
    ├── permissions.ts    # 分阶段工具权限
    ├── progress.ts       # 报告保存与展示数据
    └── ui.ts             # 计划确认、状态栏和详细报告
```

第一版保持实现集中，只有文件职责明确后再拆分内部模块。

## 14. 实施顺序

### M0：确认约束并搭建扩展骨架

- 确认 Pi 版本和扩展加载方式。
- 创建扩展包、TypeScript 配置和加载入口。
- 注册 `orchestrator/auto`，验证能够手动选择。
- 实现 Planner、Flash 及各自 thinking effort 的选择、校验和持久化。
- 使用所选模型完成最简单的每请求路由。

### M1：状态机与严格权限

- 实现所有阶段、状态数据和转换函数。
- 实现 Planner/Explorer 的只读工具拦截。
- 实现阶段提示词注入。
- 验证非法工具调用和非法阶段转换会被拒绝。

### M2：探索、完善计划与用户确认

- 实现初步计划和探索目标。
- 实现 Flash 探索报告及证据格式。
- 实现计划展示、批准、修改和取消。
- 实现重大计划变更后的重新确认。

### M3：执行、主动进度和核查

- 实现 Worker 执行和分步状态。
- 实现里程碑、阻塞和偏离报告。
- 实现 Planner 进度核查及继续/重规划决策。
- 实现 TUI 精简状态与详细报告查看。

### M4：异常回交、最终 Review 与修复

- 实现接口异常和设计决策的立即回交。
- 实现普通验证失败一次自修、连续失败后重规划。
- 实现最终 Review、局部修复和再次 Review。
- 实现所有循环上限和用户接管。

### M5：恢复与端到端验收

- 验证 resume、fork、tree 和 compaction。
- 验证模型请求重试不改变任务阶段。
- 完成真实模型的端到端任务验收。
- 记录成功率、耗时、token、模型切换和重新规划次数。

## 15. 验收场景

至少逐项验证以下真实行为：

1. 完整任务依次经过初步计划、Flash 探索、完善计划和用户确认，确认前没有代码改动。
2. Planner 和 Explorer 尝试写文件时被工具层拒绝。
3. Worker 每完成一个步骤都会主动汇报，随后由 Planner 核查。
4. 接口行为与假设不符时立即重新规划。
5. 出现未决设计决策时，Worker 不自行选择，而是交回 Planner。
6. 普通验证第一次失败由 Worker 修复，连续第二次失败回到 Planner。
7. 用户中途追加要求后，Planner 先核查进度和计划，再继续执行。
8. Worker 完成后必须经过 Planner Review，Reviewer 提出的局部问题由 Worker 修复并再次 Review。
9. Review 发现方案问题时进入重新规划；重大变更需要用户重新批准。
10. 会话恢复和 compaction 后，阶段、计划批准状态、当前步骤及循环计数保持正确。
11. 达到重规划或 Review 上限后停止循环并向用户说明当前证据和阻塞点。
12. 使用真实 Planner 和 Flash 完成一个包含探索、多文件修改和测试的任务，核对实际模型调用顺序。

交付前运行扩展的构建和静态检查，并确保所有加载、类型和打包错误均已处理。

## 16. 效果评估

使用同一批真实任务比较三种模式：

- 全程高级模型。
- 全程 Flash。
- Orchestrator。

记录：

- 任务是否满足需求和验收条件。
- 总耗时。
- 各模型输入、输出 token 和费用。
- 探索轮数、进度核查次数、重新规划次数和 Review 修复轮数。
- 计划被用户修改的比例。
- Worker 错误自行决策或漏报的次数。

先验证严格只读、计划确认和 Review 是否可靠，再根据数据调整进度核查频率和循环上限。

## 17. 已确认决策与剩余默认项

### 已确认

1. **模型与 effort 可配置**  
   提供配置界面，分别选择 Planner、Flash 及各自的 thinking effort。

2. **计划确认交互**  
   TUI 中提供“批准并执行 / 修改计划 / 取消任务”，同时允许用户用自然语言提出修改。

3. **计划变化重新确认边界**  
   需求、公开接口、外部行为、依赖方案或修改范围实质变化时重新确认；局部实现细节变化不重复打断。

4. **运行形态**  
   第一版面向交互式 TUI。Headless 是脚本或 CI 中常用的非交互运行方式，例如 `pi -p "任务"` 一次执行后退出；它没有 TUI 确认界面。第一版检测到非交互环境且需要计划批准时，明确提示改用 TUI 并停止在只读阶段。

### 采用推荐默认值

5. **Planner 和 Explorer 的命令能力**  
   禁止任意 shell；开放受控 Git/目录只读命令，白名单外的一次性只读命令由用户批准。

6. **Explorer 和 Worker 是否共享会话上下文**  
   共享。探索报告和计划结构化保存，减少上下文膨胀。

7. **进度核查频率**  
   每个计划步骤一次，阻塞、计划偏离、验证失败和用户 steering 时立即核查。

8. **循环上限**  
   计划前最多 2 轮探索；普通验证连续失败 2 次后重规划；最多 3 次重规划；每个任务最多 3 轮 Review 修复。达到上限后请求用户决策。

9. **纯问答任务流程**  
   代码修改任务走完整流程；纯解释和只读 Review 可由 Planner 直接处理，需要广泛代码调查时仍调用 Flash Explorer。

10. **计划存储位置**  
    默认保存在 Pi 会话中，通过 TUI 查看，不自动在仓库生成计划文件。

11. **扩展交付形式**  
    独立 npm 包，可通过 `pi -e` 本地加载，稳定后再安装为 Pi 扩展。

## 18. 推荐的第一版决策

如果没有额外偏好，按以下组合开始：

- 独立 TypeScript 扩展。
- 单会话、单工作区。
- Planner 和 Flash 均可选择，并分别配置 thinking effort；同一个 Flash 配置承担 Explorer 和 Worker。
- 完整代码修改流程必须经过探索、计划确认和最终 Review。
- Planner/Explorer 无任意 shell，受控只读命令由参数白名单执行，工具层强制只读。
- 每个计划步骤进行进度汇报和 Planner 核查。
- 接口异常和设计决策立即回交，连续验证失败两次回交。
- 最多 2 轮计划前探索、3 次重规划、3 轮 Review 修复。
- 第一版面向交互式 TUI；非交互环境在计划批准前停止并提示改用 TUI。
- 计划和进度保存在 Pi 会话中，不自动写入用户仓库。

## 19. 实现与验证状态

第一版已在当前目录实现并通过本机 Pi 1.11.0 验证。

实现模块：

- `src/config.ts`：模型、effort 校验和持久化。
- `src/state.ts`：阶段、计划、探索、进度与 Review 数据类型。
- `src/router.ts`：Virtual Model 路由、effort 应用和 retry 保持。
- `src/prompts.ts`：阶段提示词及阶段 continuation 指令。
- `src/permissions.ts`：阶段工具声明与执行权限。
- `src/tools.ts`：探索、计划、进度、重规划和 Review 控制工具。
- `src/ui.ts`：四步模型配置对话框、状态栏和进度部件。
- `src/index.ts`：扩展入口、会话恢复、命令、上下文同步和循环保护。
- `README.md`：安装、配置、权限、命令和验证说明。

与本机 API 对接时做出的具体实现调整：

1. Pi continuation 不会重新执行 `before_agent_start`，因此扩展在每次请求的 `context_with_system` 中直接重建当前阶段的工具声明和角色提示。
2. 所有控制工具保持可执行，模型只看到当前阶段工具；越权调用由 `tool_call` 二次拦截。
3. 阶段切换工具返回 `terminate`，在 `agent_before_settle` 中附带阶段指令并请求 continuation，避免无 runnable model context 错误。
4. 模型不支持某个 effort 时在配置层拒绝；默认配置通过 `resolveEffort` 选择受支持档位。

已执行的验证：

- 构建与类型检查通过，`pi -e . --list-models orchestrator` 和 `npm pack --dry-run` 通过。
- 非交互真实模型流程完成 `draft_plan → explore → refine_plan → awaiting_approval`，未提前写文件。
- 真实 RPC 流程完成计划确认、Worker 写入与测试、进度报告与核查、Planner Review。
- 真实 TUI 伪终端中通过 Enter 批准计划，看到 `Orchestrator 完成` 并通过测试。
- 非交互会话在 `awaiting_approval` 退出，恢复并回复“批准”后进入 `done`，测试通过。
- 实际响应记录确认 Planner 与 Flash 路由到不同模型，且配置的 effort 生效。
- 状态级验证覆盖未汇报禁止 Review、连续两次验证失败回交、重规划上限、局部 Review 修复闭环和权限白名单。
- `/orchestrator-settings` 四步对话框与 `/orchestrator-model` 命令在隔离 agent 目录验证保存，非法 effort 被拒绝。
