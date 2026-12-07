# dsh-riper5

把 RIPER-5 做成 **会话级状态机** 的 DeepSeek Harness 插件：不是只在提示词里“请遵守”，而是用沙箱、工具闸和系统提示三道闸门约束模型与工具。

> 源码版本 0.8.0。单测 115 passed / 0 failed；实机未重载验收，场景见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)。

## 它是什么

| 闸门 | 位置 | 作用 |
| --- | --- | --- |
| 沙箱闸 | `sandbox/mode` 会话事件 | 只有 EXECUTE 拥有可写沙箱；空契约时 EXECUTE 仍只读（EXECUTE 启动的后台任务保留启动时的沙箱） |
| 工具闸 | `ctx.tools.guard` | 非 EXECUTE 拒绝文件写入、schedule/team 写、提权、终端写和管理类工具；EXECUTE 只放行契约文件。`propose_plan`/`review_plan`/`submit_review` 是模式内合法工具，不受此闸限制 |
| 系统提示闸 | `systemPrompt.section`（order = `PLAN_POLICY`） | 注入当前模式职责、契约文件、审查状态与允许的下一模式 |

状态保存在 Harness 的 storage domain（`ctx.storageDomain`，`per-record` 布局：每个会话一个文档 `~/.dsh/storages/riper5/sessions/<会话id>.json`）。读取是内存同步、写入是持久化的，因此 reconnect / resume / restart 后模式仍在；fork 是新的会话 id，没有继承记录，自然作废继承的批准。

> 为什么不写自定义会话事件：DSH 的读路径遇到不认识的事件类型会拒绝重建整个会话（`contains event type ... unknown to this harness`），除非信封带 `ignorable: true`，而 `Session.append()` 没有设置该标记的入口。状态因此放在 storage domain；`sandbox/mode` 仍是 Harness 原生事件。

## 设计要点

- **状态机在插件里**：模式、planId、契约、blockers、blockedHash、pending review 都按会话存放在 storage domain；模型只能通过工具和用户命令改变状态。
- **三道闸门互相独立**：沙箱管文件系统，工具闸管能力，提示闸只负责“告知当前职责”；任何一道被拒绝的调用都是最终结果。
- **批准不继承**：fork 是新的会话 id；子代理只继承只读模式，不继承 planId/contract，避免借子代理写父会话文件。
- **审查与执行分开**：PLAN 审计划，REVIEW 审实施；阻断只能通过修改计划、独立审查或显式忽略/取消解除。

## 快速开始

### Desktop 客户端（Electron）

1. 打开左侧边栏的 **插件** 面板。
2. 点 **添加插件** → **安装第三方插件**。
3. 在 **包名或地址** 填入 `https://github.com/firefoxst/dsh-riper5#<40位commit>`；也接受 `github:firefoxst/dsh-riper5#<commit>`。
4. 点 **安装**；若出现构建脚本确认，确认后继续。
5. 在已安装列表找到 “RIPER-5 会话协议”，打开启用开关；按提示重启 DSH。

Desktop profile 由 Electron 独占，不能用 CLI 管理；开发调试时第 3 步也可填本仓库的绝对路径（如 `D:\Workspace\riper5-plugin`）。

### web profile（CLI）

```bash
# <SHA> 换成 40 位 commit
dsh plugin --profile web add "github:firefoxst/dsh-riper5#<SHA>"
```

装完后在 **插件** 页启用 “RIPER-5 会话协议”，按提示重启进程。

校验：`dsh --profile web --dump-config | Select-String riper5`（Linux 用 `grep -n riper5`）。完整的 profile 选择、CLI 路径、升级、卸载、排障和旧日志修复：[docs/INSTALL.md](docs/INSTALL.md)。

## 模式

| 模式 | 沙箱 | 允许做什么 |
| --- | --- | --- |
| `RESEARCH`（默认） | read-only | 只读调查，输出事实与未知项 |
| `INNOVATE` | read-only | 多方案比较，等用户选择 |
| `PLAN` | read-only | 写计划、调用 `propose_plan`；按用户命令做自审或独立审查；等用户批准 |
| `EXECUTE` | workspace-write（空契约时 read-only） | 只修改契约文件，按计划实施 |
| `REVIEW` | read-only | 调用 `submit_review` 做自审或独立审查 |
| `OFF` | 还原 engage 前的模式 | 插件不干预（保留 denyTools/denyPrefixes） |

`/mode off` 会还原 engage 时的沙箱模式、终止本会话及其子代理所属的后台任务（不碰无主任务），并关闭对应终端。若此时有独立审查在途，会 dispose 审查员 activation、丢弃其结果，且不会把审查员会话置 OFF 或还原为可写沙箱（审查员保持只读直到释放）。

## 典型流程

```text
RESEARCH → PLAN：propose_plan → 审查/独立审查 → 批准 → EXECUTE → /mode review → REVIEW：submit_review
```

```text
RESEARCH → INNOVATE, PLAN
INNOVATE → RESEARCH, PLAN
PLAN     → RESEARCH, INNOVATE, EXECUTE
EXECUTE  → PLAN, REVIEW
REVIEW   → PLAN, EXECUTE
任意模式 → OFF
OFF      → RESEARCH
同模式    → no-op
```

- `PLAN→EXECUTE` 只能通过批准命令；`EXECUTE→REVIEW` 只能从 EXECUTE 进入；`REVIEW→EXECUTE` 仅在审查无阻断时按上次契约就地返工。
- 回退边用于返工：`EXECUTE→PLAN`、`REVIEW→PLAN/EXECUTE`、`PLAN→RESEARCH/INNOVATE`。
- 插件内部转场（初始化、子代理钉只读、审查员会话、阻断回退）不走矩阵。
- `strictTransitions: false` 可关闭矩阵，但仍保留“EXECUTE 需干净草稿、REVIEW 需已执行计划”两条前提。

## 使用示例

```text
/mode plan
  → 模型 propose_plan（只存草稿）
  → 用户：审查 / 独立审查 / 进入执行模式 / 修改 / 取消计划
进入执行模式
  → 模型只改契约文件
/mode review
  → 模型 submit_review（自审，或按独立审查请求另起审查员）
```

每一步都以插件的状态与闸门为准；模型不能自行批准，也不能绕过被拒绝的工具调用。

## 命令

```text
/mode               显示当前模式、planId、契约、审查状态、沙箱
/mode research      切换模式（也支持 研究/创新/规划/执行/评审/关闭，大小写不敏感）
/mode execute       批准 PLAN 中的干净草稿并进入 EXECUTE；REVIEW 无阻断时按上次契约就地返工
/mode review        只能从 EXECUTE 进入
/mode off           退出并还原沙箱、终止 job、关闭终端
```

切换模式有两个入口：`/mode` 命令，或文本命令。`/mode` 在 turn 进行中会被拒绝（“本步结束后再切”）；文本命令按“立即生效”处理。

### 文本命令

只认**交互式用户消息**；代码围栏、行内代码、`>` 引用行和成对引号（`“…”`、`『…』`、`「…」`、`"…"`，允许反向引号）里的内容会被跳过。

| 意图 | 示例 | 规则 |
| --- | --- | --- |
| 切模式 | `mode plan`、`进入规划模式`、`进入规划模式，先看 X`、`然后进入规划模式`、`切到研究模式` | 触发词可在句中；立即切换；剩余文本照常作为本轮指令 |
| 批准并执行 | `进入执行模式`、`先做 X，然后进入执行模式`、`批准执行`、`按规划执行`、`/mode execute` | 必须是整句或首/末子句；需要 PLAN + 干净草稿，或 REVIEW 无阻断（复用上次契约） |
| 强制批准 | `忽略阻断并执行` | 仅当草稿有阻断项 |
| 自审 | `审查`、`自审`、`审查计划`、`审查实施` | PLAN 有草稿，或 REVIEW 已绑定计划 |
| 独立审查 | `独立审查`、`独立评审`、`用独立审查员` | 按子句精确匹配；可和模式切换同句 |
| 取消审查 | `取消审查`、`取消独立审查` | 清除待处理/在途独立审查；不改变模式、不自动清 blocker |
| 修改 | `修改`、`按意见修改` | 仅当 PLAN 有阻断等待 |
| 取消计划 | `取消计划` | 仅当 PLAN 有草稿 |
| 回到规划 | `回到规划` | 仅当 REVIEW |
| 忽略并留在审查 | `忽略并留在审查` | 仅当 REVIEW 有阻断 |
| 退出 | `/mode off`、`退出`、`关闭` | 任意模式 |

规则：

- 否定词（`不/别/没/不要/不用/并不/无需/暂不` 等）在触发词前 10 个字符内 → 不切换。
- 条件/时序词（`等/待/如果/假如/若/除非/之后/以后/完成后/暂时/先不/明天/稍后/晚点/回头`）→ 不切换，只提示单独发送命令。`然后/接着` 算顺序，不算条件；`修订后进入执行模式` 仍按条件/时序处理，修订完成后需单独发送 `进入执行模式`。
- 同一句出现两个不同模式目标 → 不切换，提示用 `/mode`。
- 批准不认 `同意/可以/批准`，避免把澄清回答误当批准。
- 文本触发不排队：turn 正在执行时收到这类消息会立即切换，本轮下一次工具调用即按新模式与沙箱执行。
- 模式切换与审查/取消命令可同句：`进入审查模式。独立审查` 先切 REVIEW，再按子句记录 independent pending；`进入规划模式。审查` 同理。切换失败时保留当前模式，合法审查请求仍在当前模式处理。
- 自审/独立审查/取消审查按子句匹配：子句经 `请/先/然后/接着/再` 等前缀归一化后必须精确等于命令短语；`审查一下`、`独立审查一下` 不触发。
- 引用文本只作为报告，不触发模式或审查命令；需要执行请去掉引号单独发送。

## PLAN

计划必须是 markdown：

1. `# 标题` 开头；
2. 有非空的 `## 目标`、`## 步骤`、`## 验证方式` 段；
3. `## 步骤` 内是从 `1` 开始的连续编号列表（不能跳号）；
4. 待改文件写成 `- 文件：相对或绝对路径`（支持反引号，一行多个用顿号分隔），可写在步骤下或可选的 `[更改规划]` 段；两处都写时取并集；
5. 文件行只能出现在 `## 步骤` 或 `[更改规划]` 段；代码围栏里的示例不算契约或步骤。

`propose_plan` **只存草稿**，不会自动批准、不会自动进入 EXECUTE。模型应把计划正文完整展示给用户，然后等待命令。

PLAN 的审查需要用户命令：

- `审查` → 模型调用 `review_plan`，提交 `basis`（可选）与 `findings`；每条 finding 必须有 `evidence`（命令输出或 `文件:行`），severity 为 `info|warning|blocker`。
- `独立审查` → 插件启动全新只读审查子代理，父代理不能自填结论。
- 审查完成会记录 `self`/`independent` 档位；留在 PLAN，是否修订、是否再审由用户决定。
- 部署可用 `reviewMode: "auto-self"` 要求每次提交先完成自审才能批准；默认 `on-request`。

**阻断**：任一 `blocker` 会结束当前 turn 并冻结 `propose_plan` 与自审路径，直到用户下一条消息。用户可回复：

- `修改`（或直接给修订指令）→ 模型修订后重新 `propose_plan`；计划阻断下与当前草稿同 hash 的原样重提会被拒绝；
- `忽略阻断并执行` → 记录覆盖审计，批准并进入 EXECUTE；
- `独立审查` → 再用独立审查复核；
- `取消计划` → 丢弃草稿，留在 PLAN；
- 阻断存在时不能再跑一次自审把 blocker 清零。`blockedHash` 会跨 `PLAN→RESEARCH→PLAN` 保留，仅在修改后的新计划（不同 hash）、override 批准、取消计划或 OFF 时清空；`取消审查` 保留 blocker 与 `blockedHash`，只清 pending。

**批准**：用户发送 `进入执行模式`（或 `/mode execute`、`批准执行`、`按规划执行`），插件批准草稿并立即进入 EXECUTE。批准后长期有效，直到离开 EXECUTE（包括重新规划）或 `/mode off`。

## EXECUTE

`write`/`edit` 按 `file_path`、`str_replace_editor` 按 `path`、`apply_patch` 按补丁头（`*** Add File:`、`*** Update File:`、`*** Delete File:`、`*** Move to:`）解析目标路径，与契约文件做**绝对路径规范化后的精确匹配**（Windows 大小写不敏感）；越界或解析不出路径都会 fail-closed 拒绝。契约在提交计划时记录基准目录 `base`：声明文件按 `base` 解析、候选路径按当前 cwd 解析，因此批准后 `cd` 不会把同一相对路径指向别的文件。

空契约时 `contract.files` 为空，`write/edit/apply_patch/str_replace_editor` 全拒；沙箱与 shell 的具体表现见“已知限制”。需要写文件请在计划里列出 `- 文件：`，或用 `emptyContractSandbox: "workspace-write"` 明确放宽。

`shell` 与 `run_code` 的非只读副作用不在契约内（见“已知限制”），但非 EXECUTE 模式会拒绝任何 shell/`run_code` 的 `sandbox_permissions`，`strictBash` 也覆盖全部 shell；`terminal_list`/`terminal_read` 和 `mcpReadOnlyTools` 白名单在只读模式可用。完成后请用户 `/mode review`。

## REVIEW

- `blockers=0` 时默认自审：`submit_review({ basis?, findings, focus? })`，每条 finding 必须有 `evidence`。进入 REVIEW 本身授权默认自审，不需要再发“审查”。
- `独立审查` 后，模型调用 `submit_review` 时不传 findings，由插件启动全新审查员；未记录独立请求又没传 findings 时，错误会同时提示“自审请提交 findings；独立审查请让用户单独发送「独立审查」”。
- `blockers>0` 时自审被禁：请回到规划、独立审查或忽略并留在审查，不能靠再跑一次自审清零。
- 任一 blocker：记录审查结果与审计条目，**本轮结束**，会话留在 REVIEW；用户可 `回到规划`（REVIEW→PLAN）、`忽略并留在审查` 或 `独立审查`。
- 无 blocker：结论为 `实施与规划完全匹配`，保持 REVIEW 只读。
- 没有计划正文时 `submit_review` 失败关闭，需重新走 PLAN→EXECUTE。
- 审查完成会替换 `requestReview` 写入的 notice；独立审查失败（缺 subagents、provider 不满足、超时）会保留 pending，可用 `取消审查` 解锁后批准，或重试。

## 状态与生命周期

- **初始化**：会话第一次 `agent/pre-step` 时写入初始状态（默认 RESEARCH），并记录 engage 前的沙箱模式（`sandboxBefore`）。
- **持久化**：状态变更同步更新内存，并按会话串行排入 `storageDomain` 写入链；`findings`、`pendingReviewRequest`、`blockedAt`、`blockedHash`、`reviewScope` 都在记录里。写入失败会显示在 `/mode`；没有 `storageDomain` 时仅内存，重启回到 RESEARCH（只读）。
- **变更时机**：`/mode` 在 turn 进行中拒绝；文本命令立即生效；审查进行中拒绝批准/切换（`/mode off` 例外，会取消审查并丢弃在途结果）。
- **子代理**：子会话只继承父会话的只读模式（父为 EXECUTE 或 OFF 时落到 RESEARCH），不继承 `planId`/`planApproved`/`contract`；父代理降级为只读时，存活子代理被钉为只读并清空 planId。
- **fork**：fork 是新的会话 id；seeded fork 按新根处理并回到 RESEARCH，即使万一存在带批准的记录，EXECUTE 也会降为 PLAN。
- **阻断冻结**：blocker 写入 `blockedAt` 并结束本轮；下一条用户消息解除冻结，但 `blockers`/`blockedHash` 仍在，自审路径被拒，直到修改后的新计划、独立审查或显式忽略/取消。

## 配置

```yaml
- insert:
    - id: riper5
      name: dsh-riper5
      config:
        manageSandbox: true          # 写 sandbox/mode 事件，让沙箱与模式一致
        strictBash: false            # true = 非 EXECUTE 模式完全禁用 bash
        executeMode: workspace-write # 或 "restore"：EXECUTE 沿用 engage 前的沙箱
        textModeSwitch: true         # 整句/文本模式切换与普通批准命令；false 时改用 /mode（审查与阻断决定仍可用文本）
        reviewMode: on-request       # on-request（默认）或 auto-self（提交后强制先自审）
        emptyContractSandbox: read-only # 空契约时 EXECUTE 的沙箱；或 workspace-write
        strictTransitions: true      # 启用模式矩阵
        reviewProvider: spawn        # 独立审查用的 subagent provider；fork 默认被拒
        reviewTimeoutMs: 600000      # 独立审查超时（毫秒）
        reviewAgentPreset: null      # 可选：审查员 agent preset（要求 spawn 类 provider）
        reviewAgentOptions: null     # 可选：{ provider, model, reasoningEffort, maxTokens }；provider 必须等于 reviewProvider
        allowContextInheritingReviewer: false # 是否允许 fork 类 provider 当独立审查员
        denyTools: []                # 任何模式下都拒绝的工具名
        denyPrefixes: []             # 任何模式下都拒绝的工具名前缀
        shellTools: ["bash", "pwsh", "powershell", "shell"]
        mcpReadOnlyTools: []         # read-only 模式可用的 MCP 工具名或前缀（如 "mcp__search*"）
        revokeRunningWork: true      # 离开 EXECUTE 时终止本会话与子代理的 job 并关闭终端
```

未知配置键会在加载时报错，避免拼写错误静默关闸。0.8.0 移除了 `reviewPolicy`、`autoApproveText`、`reviewProtectedPaths`、`reviewLowRiskPaths`、`reviewScopedTimeoutMs`：加载时会报明确迁移错误。`reviewAgentOptions.provider` 必须与 `reviewProvider` 一致。

## 兼容性

- Node.js `>=24.9.0`；插件零外部依赖。
- DSH `>=0.2.2-rc.3 <0.3.0`（当前在 0.2.2-rc.5 上验证）。
- 与 `dsh-plan-mode` 可共存，但不建议在同一会话同时启用两套规划提示。
- 需要独立审查时，部署必须提供 `subagents` 服务与本地 spawn 类 provider。

## 已知限制

### 沙箱与契约

- **空契约**：EXECUTE 只读（依赖 `manageSandbox:true`，默认），任何写入（含 shell）都会失败；`manageSandbox:false` 时写入工具仍被拒，但 shell 不受沙箱限制。需要写文件必须列 `- 文件：`，或显式设 `emptyContractSandbox:"workspace-write"`。
- **只读模式会禁掉构建/测试写盘**：`manageSandbox:true` 时非 EXECUTE 的沙箱是 read-only，`npm test` 写快照/coverage 之类会失败；独立审查员同样只读，写盘类验证会记为 info 并标注“未验证”。
- **`shell` 不受契约约束**：契约只校验 `write`/`edit`/`apply_patch`/`str_replace_editor`；`bash`/`pwsh` 的写副作用只受沙箱约束。要完全封死请开 `strictBash:true`。
- **`run_code` 不受契约约束**：EXECUTE 下 PTC 的 `run_code` 可在沙箱内写契约外路径；非 EXECUTE 下只有解析到的真实沙箱为 `read-only` 且未带 `sandbox_permissions` 才放行。
- **office/团队工具不进入契约**：`office_*` 在 EXECUTE 下仍可调用；非 EXECUTE 下 `office_convert`/`office_recalculate` 被拒绝，`office_render` 只读可用。`team_task_*` 的 create/update、`plugin_manager` 写操作、`create_worktree`、`schedule_*` 的 create/edit 在 EXECUTE 下仍可调用；部署应通过 `denyTools`/`denyPrefixes` 进一步收紧。

### 审查

- **自审不是独立审查**：默认 `on-request` 下，用户可以不经审查直接批准；`reviewMode:"auto-self"` 只是强制自审，仍由作者自证。真正的独立检查需要用户说「独立审查」。
- **独立审查依赖 `subagents`**：部署必须提供该服务和可用的本地 `reviewProvider`（默认 `spawn`，要求 `prepareContinuable`）；失败（缺失、非本地、不支持 `outputSchema`、超时）会失败关闭。
- **独立审查要求可管理的只读沙箱**：`manageSandbox:false` 且部署默认沙箱不是 `read-only` 时，独立审查在启动前失败关闭；`strictBash:true` 时审查员无法运行只读验证命令，只能静态阅读。
- **审查员看不到对话**：它只拿到计划正文、契约文件、cwd 和 data-fenced 的 `focus`，必须自己读工作区；每次独立审查消耗一个子代理。
- **审查 findings 会截断**：返回前按 20 条 × 500 字符截断（blocker 优先）；storage 的 `findings` 与 plan-review/review 的 audit 条目保留同一份截断记录，不保留完整原文。批准时只清 `blockers`，findings 保留并在 EXECUTE 提示中展示最多 5 条。
- **阻断后的“修改”不校验内容**：同 hash 原样重提会被拒绝；但字符级修改后的新计划在默认 `on-request` 下仍可由用户批准，插件无法判断修改是否真正解决 blocker。

### 状态与兼容

- **批准没有 TTL**：草稿会一直等待；`/mode` 显示待批准。建议用完 `/mode off` 或 `取消计划`。
- **状态持久化是尽力而为**：写入按会话串行，失败会显示在 `/mode`，但没有 WAL；进程被强杀时最后一次写入可能丢失。没有 `storageDomain` 时只保存在内存。
- **与 dsh-plan-mode 共存**：两者都会注入规划提示；建议二选一，或在 preset 中禁用 plan-mode。
- **权限预设读数显示 `custom`**：本插件只写 `sandbox/mode`，不改 `permission/preset`；`/mode off` 会还原沙箱但不恢复预设名。
- **文本触发**：条件/时序句不切换（`修订后进入执行模式` 需修订后单独发送批准）；同一句多个模式目标不切换；成对引号里的命令不执行；审查/自审/取消审查按子句精确匹配；只对根会话生效。
- **子代理不继承批准**：spawn/fork 的子会话只继承只读模式，父为 EXECUTE 或 OFF 时落到 RESEARCH。
- 本插件零外部依赖；`apply_patch` 的路径解析覆盖常见 Codex 补丁头，自定义格式需自行确认。

## 目录结构

```text
lib/
  index.js      插件入口、文本通道、审查工具
  protocol.js   模式矩阵、意图/计划解析、guard 决策
  state.js      状态折叠、持久化记录、audit
  review.js     审查 schema、审查员提示、finding 归一化
test/           单元测试
docs/           安装与验收文档
tools/          旧日志修复工具
cordis.patch.yml
```

## 常见问题

- **`/mode execute` 没生效？** 需要 PLAN 的干净草稿，或 REVIEW 无阻断；`同意/可以/批准` 不算批准命令。
- **为什么 `bash` 还能写？** 契约只约束写入工具，shell 的副作用只受沙箱约束；要完全封死非 EXECUTE 的 shell 请开 `strictBash:true`。
- **为什么独立审查启动失败？** 检查 `subagents` 服务、`reviewProvider` 是否本地且支持 `outputSchema`，以及 `manageSandbox` 与默认沙箱是否满足只读前提。
- **为什么模式没切过去？** 命中否定/条件/多目标/引用守卫时只给提示；按提示去掉引号、改用 `/mode` 或单独发送命令。
- **改了源码但行为没变？** Desktop 的已装副本不是工作区源码；重装/重载插件并重启对应进程后才会生效。

## 开发与测试

```bash
node --test --test-isolation=none
```

- `lib/index.js`：插件入口、文本通道、审查工具、闸门接线。
- `lib/protocol.js`：模式矩阵、意图解析、计划解析、guard 决策。
- `lib/state.js`：状态折叠、持久化记录、audit。
- `lib/review.js`：审查 schema、审查员提示、finding 归一化。
- `docs/`：安装、验收；`CHANGELOG.md`：版本历史；`tools/`：旧日志修复工具。

## 测试与验收

```bash
node --test --test-isolation=none
```

当前源码单测为 115 passed / 0 failed；**未重载插件、未重启进程、未做实机验收**。安装副本与 14 个实机场景见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)。旧版（≤0.2.0）污染日志的修复工具用法见 [docs/INSTALL.md](docs/INSTALL.md#repair)。

## 变更记录

历史版本与升级迁移见 [CHANGELOG.md](CHANGELOG.md)。

## License

MIT。见仓库 `package.json` 的 `license` 字段。
