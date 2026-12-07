# dsh-riper5

把 RIPER-5 做成 **会话级状态机** 的 DeepSeek Harness 插件：用三道闸门约束模型和工具，而不是只在系统提示里“请遵守”。

| 闸门 | 位置 | 作用 |
| --- | --- | --- |
| 沙箱闸 | `sandbox/mode` 会话事件 | 只有 EXECUTE 拥有可写沙箱；空契约时 EXECUTE 也是只读（EXECUTE 启动的后台任务保留启动时的沙箱） |
| 工具闸 | `ctx.tools.guard` | 非 EXECUTE 拒绝写入/计划/提权类工具；EXECUTE 按契约白名单放行 |
| 系统提示闸 | `systemPrompt.section`（order = `PLAN_POLICY`） | 注入当前模式职责、契约文件、审查状态与允许的下一模式 |

状态保存在 Harness 的 storage domain（`ctx.storageDomain`，`per-record` 布局：每个会话一个文档 `~/.dsh/storages/riper5/sessions/<会话id>.json`），读取是内存同步、写入是持久化的，因此 **reconnect / resume / restart 后模式仍在**；**fork 是新的会话 id，没有继承记录，自然作废继承的批准**。

> **为什么不再写会话事件**：DSH 的读路径遇到不认识的事件类型会拒绝重建整个会话（"contains event type ... unknown to this harness"），除非信封带 `ignorable: true`，而 `Session.append()` 没有设置该标记的入口——插件写自定义事件会让会话历史彻底打不开。状态因此改为 storage domain；`sandbox/mode` 仍然写会话事件，因为那是 Harness 原生类型。

## 会话视图（已移除）

旧版本注册过一个 `riperMode` 投影并向客户端暴露 wire 视图（模式卡片）；由于投影只能从会话日志折叠，而插件不再写自定义事件，该投影已移除。需要展示模式时请读 `/mode` 命令输出。

## 模式

| 模式 | 沙箱 | 允许做什么 |
| --- | --- | --- |
| `RESEARCH`（默认） | read-only | 只读调查，输出事实与未知项 |
| `INNOVATE` | read-only | 多方案比较，等用户选择 |
| `PLAN` | read-only | 写计划、调用 `propose_plan`；按用户命令做自审或独立审查；等用户批准 |
| `EXECUTE` | workspace-write（空契约时 read-only） | 只修改契约文件，按计划实施 |
| `REVIEW` | read-only | 调用 `submit_review` 做自审或独立审查 |
| `OFF` | 还原 engage 前的模式 | 插件不干预（保留 denyTools/denyPrefixes） |

`/mode off` 会还原 engage 时的沙箱模式、终止本会话及其子代理所属的后台任务（不碰无主任务），并关闭对应终端。若此时有独立审查在途，会先 dispose 审查员 activation、递增 generation 丢弃其结果，且不会把审查员会话置 OFF 或还原为可写沙箱（审查员保持只读直到释放）。

## 安装

安装源只有一个：公开 GitHub 仓库 `firefoxst/dsh-riper5`（安装免凭据）。包本身既是 bundle（`package.json` 的 `dsh.bundle.patch`）又是插件，依赖里写的是包名，补丁行也是同一个包名，因此不出现机器相关路径。注意：**CLI 只写依赖，不会替你选中 bundle**，选中要在 Plugins 页做一次。

### 装到哪个 profile

- 客户端（Desktop）：`desktop` profile
- 浏览器 GUI（`dsh web`）：`web` profile
- 同一台机器两者都用时，各执行一次；插件状态按会话隔离，互不影响。
- 别把两者搞混：用浏览器打开 Desktop 应用自带的本地地址（Electron 托管）时仍是 `desktop` profile；只有 `dsh --profile web` / `dsh web` 启动、并打印带 token 的 `dsh web:` 地址的进程才是 `web` profile。

### 命令（Windows / Linux 通用）

```bash
# <profile> 取 web；desktop profile 由 Electron 独占，改用 Plugins 页安装
# <SHA> 换成 40 位 commit
dsh plugin --profile web add "github:firefoxst/dsh-riper5#<SHA>"
```

`dsh` 不在 PATH 时（例如只装了 Desktop 客户端），用 DSH 自带的 CLI：

```powershell
& "<install-dir>\resources\runtime\cli\bin\dsh.cmd" plugin --profile web add "github:firefoxst/dsh-riper5#<SHA>"
```

`<install-dir>` 指 DSH 安装目录（Windows 在用户级 `Programs` 目录下，Linux 为安装包解出的目录），按本机实际位置填写。

装完还要**启用一次**：`dsh plugin add` 只把包写进 profile 的 `dependencies`，不会写 `dsh.profile.bundles`。打开对应 surface 的 **Plugins** 页，找到 “RIPER-5 会话协议”，启用后重启进程。

校验：`web` profile 可以用 CLI 组合；`desktop` profile 由 Electron 独占，CLI 会报 `profile "desktop" is managed exclusively by the Electron application`，改用 Plugins 页看行状态。

```bash
dsh --profile web --dump-config | grep -n riper5
```

```powershell
& "<install-dir>\...\dsh.cmd" --profile web --dump-config | Select-String riper5
```

`plugin_manager` 的 `install_bundle`（Plugins 页的安装入口）与 CLI 不同：安装后会自动选中 bundle。

排障：若 `--dump-config` 里 `riper5` 出现两段、且第二段带 `disabled: true`（来源是 profile 的 `cordis.patch.yml`），说明插件被显式关闭；在 Plugins 页启用，或删掉该覆盖块后重启。

### 钉 commit 与升级

- 安装 spec 必须钉**完整 40 位 commit**：只有这种依赖才拥有 `update` 通道；分支或 tag 依赖会被标为不可更新。
- 升级：每台机器把 `<SHA>` 换成新 commit 重装（或对已装 bundle 执行 update）。回退：换回旧 `<SHA>`。
- 仓库地址 + commit 是唯一版本标识；`package.json` 的 `version` 只用于展示与诊断。

### 与 `dsh-plan-mode` 共存

`web` profile 的 standard preset 自带 `dsh-plan-mode`，它与本插件都会注入规划提示。只要不主动启用 plan-mode，两者互不干扰；若要同一会话并用，建议二选一：按 DSH 文档覆盖 `preset-standard` 声明，移除其中的 `planning` 组。

## 使用

### `/mode` 命令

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
| 切模式 | `mode plan`、`进入规划模式`、`进入规划模式，先看 X`、`先做 X，然后进入执行模式`、`切到研究模式`、`切到创新模式` | 触发词可在句中；立即切换；剩余文本照常作为本轮指令 |
| 批准并执行 | `进入执行模式`、`批准执行`、`按规划执行`、`/mode execute` | 必须是整句或首/末子句；需要 PLAN + 干净草稿，或 REVIEW 无阻断（复用上次契约） |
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
- 条件/时序词（`等/待/如果/假如/若/除非/之后/以后/完成后/暂时/先不/明天/稍后/晚点/回头`）→ **不切换**，只提示单独发送命令。`然后/接着` 算顺序，不算条件；`修订后进入执行模式` 仍按条件/时序处理，修订完成后需单独发送 `进入执行模式`。
- 同一句出现两个不同模式目标 → 不切换，提示用 `/mode`。
- 批准不认 `同意/可以/批准`，避免把澄清回答误当批准。
- 文本触发不排队：turn 正在执行时收到这类消息会立即切换，本轮下一次工具调用即按新模式与沙箱执行。
- 模式切换与审查/取消命令可同句：`进入审查模式。独立审查` 先切 REVIEW，再按子句记录 independent pending；`进入规划模式。审查` 同理。切换失败时保留当前模式，合法审查请求仍在当前模式处理。
- 自审/独立审查/取消审查按**子句**匹配：子句经 `请/先/然后/接着/再` 等前缀归一化后必须精确等于命令短语；`审查一下`、`独立审查一下` 不触发。
- 引用文本只作为报告，不触发模式或审查命令；需要执行请去掉引号单独发送。

### PLAN：`propose_plan`

计划必须是 markdown，且满足：

1. `# 标题` 开头；
2. 有非空的 `## 目标`、`## 步骤`、`## 验证方式` 段；
3. `## 步骤` 内是从 `1` 开始的连续编号列表（不能跳号）；
4. **文件行可选**：待改文件写成 `- 文件：相对或绝对路径`（支持反引号，一行多个用顿号分隔），可写在步骤下或可选的 `[更改规划]` 段；两处都写时取并集；
5. 文件行只能出现在 `## 步骤` 或 `[更改规划]` 段；代码围栏里的示例不会被当成契约或步骤。

提交后 `propose_plan` **只存草稿**，不会自动批准、不会自动进入 EXECUTE。模型应把计划正文完整展示给用户，然后等待命令。

**审查**由用户命令触发，默认种类是自审：

- `审查` → 模型调用 `review_plan`（PLAN）或 `submit_review`（REVIEW），提交 `basis`（可选）与 `findings`。每条 finding 必须有 `evidence`（命令输出或 `文件:行`），severity 为 `info|warning|blocker`。自审要求第三方视角、外部基准（测试/规格/diff/文件）、批判性检查。
- `独立审查` → 插件启动全新只读审查子代理，父代理不能自填结论；独立请求由文本命令记录，模型不能自行声明。
- 审查完成会记录 `self`/`independent` 档位；**留在 PLAN**，是否修订、是否再审由用户决定。
- 部署可用 `reviewMode: "auto-self"` 要求每次提交先完成自审才能批准；默认 `on-request`，不自动审查。
- 审查进行中可用 `取消审查` 清除待处理请求或在途独立审查；取消会 dispose activation、丢弃在途结果，但保留已记录的 blocker 等待用户决定。

**阻断**：任一 `blocker` 会结束当前 turn 并冻结 `propose_plan`/`review_plan`/`submit_review` 的自审路径，直到用户下一条消息。用户可回复：

- `修改`（或直接给修订指令）→ 模型修订后重新 `propose_plan`；计划阻断下与当前草稿同 hash 的原样重提会被拒绝；
- `忽略阻断并执行` → 记录覆盖审计，批准并进入 EXECUTE；
- `独立审查` → 再用独立审查复核；
- `取消计划` → 丢弃草稿，留在 PLAN；
- 阻断存在时不能再跑一次自审把 blocker 清零；只能修改计划、独立审查或显式忽略/取消计划。`blockedHash` 会跨 `PLAN→RESEARCH→PLAN` 保留，仅在修改后的新计划（不同 hash）、override 批准、取消计划或 OFF 时清空；`取消审查` 保留 blocker 与 `blockedHash`，只清 pending。

**批准**：用户发送 `进入执行模式`（或 `/mode execute`、`批准执行`、`按规划执行`），插件批准草稿并立即进入 EXECUTE。批准后长期有效，直到离开 EXECUTE、`/mode off` 或重新提交计划。REVIEW 无阻断时，同一命令会按上次审查的契约回到 EXECUTE 就地返工（不再新起计划）；有阻断时只能回到规划或忽略并留在审查。

**空契约**：计划没有文件行时，`contract.files` 为空；EXECUTE 沙箱默认变成 `read-only`，`write/edit/apply_patch/str_replace_editor` 全拒，shell 写盘也会失败。需要写文件时请在计划里列出 `- 文件：`。部署可用 `emptyContractSandbox: "workspace-write"` 放宽（明确接受 shell 可写）。

### EXECUTE：契约白名单

`write` / `edit` 按 `file_path`、`str_replace_editor` 按 `path`、`apply_patch` 按补丁头（`*** Add File:`、`*** Update File:`、`*** Delete File:`、`*** Move to:`）解析目标路径，与契约文件做 **绝对路径规范化后的精确匹配**（Windows 大小写不敏感）；越界或解析不出路径都会 fail-closed 拒绝。契约在提交计划时记录基准目录 `base`：声明文件按 `base` 解析、候选路径按当前 cwd 解析，因此批准后 `cd` 不会把同一相对路径指向别的文件。

**空契约**下任何文件写入都会被拒（“契约未声明文件”）。`shell` 与 `run_code` 的非只读副作用不在契约内（见“已知限制”），但非 EXECUTE 模式会拒绝任何 shell/`run_code` 的 `sandbox_permissions`，`strictBash` 也覆盖全部 shell；`terminal_list`/`terminal_read` 和 `mcpReadOnlyTools` 白名单在只读模式可用。

### REVIEW：`submit_review`

- 默认自审：`submit_review({ basis?, findings, focus? })`，每条 finding 必须有 `evidence`；`/mode review` 后未发「审查」也可直接自审（这是进入 REVIEW 的默认流程）。
- 用户说 `独立审查` 后，模型调用 `submit_review` 时不传 findings，由插件启动全新审查员；未记录独立请求又没传 findings 时，错误会同时提示“自审请提交 findings；独立审查请让用户单独发送「独立审查」”。
- 任一 blocker：记录审查结果与审计条目，**本轮结束**，会话留在 REVIEW；用户可 `回到规划`（REVIEW→PLAN）、`忽略并留在审查` 或 `独立审查`；阻断存在时自审路径被拒，不能靠再跑一次自审清零。
- 无 blocker：结论为 `实施与规划完全匹配`，保持 REVIEW 只读。
- 没有计划正文时 `submit_review` 失败关闭，需重新走 PLAN→EXECUTE。
- 审查完成会替换 `requestReview` 写入的 notice，`/mode` 不再显示“已记录…请求”的旧提示。
- 独立审查失败（缺 subagents、provider 不满足、超时）会保留 pending，可用 `取消审查` 解锁后批准，或重试。

## 模式矩阵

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

- `PLAN→EXECUTE` 只能通过批准命令；`EXECUTE→REVIEW` 只能从 EXECUTE 进入。
- `REVIEW→EXECUTE` 仅在审查无阻断时按上次已批准的契约就地返工；有阻断时只能 `回到规划` 或 `忽略并留在审查`。
- 回退边用于返工：`EXECUTE→PLAN`、`REVIEW→PLAN/EXECUTE`、`PLAN→RESEARCH/INNOVATE`。
- 插件内部转场（初始化、子代理钉只读、审查员会话、阻断回退）不走矩阵。
- `strictTransitions: false` 可关闭矩阵（保留“EXECUTE 需干净草稿、REVIEW 需已执行计划”两条前提）。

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

未知配置键会在加载时报错，避免拼写错误静默关闸。0.8.0 移除了 `reviewPolicy`、`autoApproveText`、`reviewProtectedPaths`、`reviewLowRiskPaths`、`reviewScopedTimeoutMs`：加载时会报明确迁移错误，不会静默降级。`reviewAgentOptions.provider` 必须与 `reviewProvider` 一致。

## 生命周期与状态

- **初始化**：会话第一次 `agent/pre-step` 时写入初始状态（默认 RESEARCH），并记录 engage 前的沙箱模式（`sandboxBefore`）。
- **持久化**：每次状态变更同步更新内存，并按会话串行排入 `storageDomain` 的写入链；`findings`、`pendingReviewRequest`、`blockedAt`、`blockedHash`、`reviewScope` 都在记录里。写入失败会在 `/mode` 状态里显示；没有 `storageDomain` 服务时降级为仅内存，重启后回到 RESEARCH（只读，不会放开闸门）。
- **变更时机**：`/mode` 在 turn 进行中拒绝；文本命令立即生效；审查进行中拒绝批准/切换（`/mode off` 例外，会取消审查并丢弃在途结果）。
- **子代理**：子会话只继承父会话的只读模式（父为 EXECUTE 或 OFF 时落到 RESEARCH），**不继承 `planId`/`planApproved`/`contract`**，因此 spawn 或 fork 出来的会话都不能直接写父会话的契约文件；父代理一旦降级为只读模式，存活子代理被钉为只读并清空它们的 planId。
- **fork**：fork 产物是新的会话 id，seeded fork 按新根处理并回到 RESEARCH；即使万一存在带批准的记录，EXECUTE 也会降为 PLAN 并清空 planId/契约。
- **阻断冻结**：审查出 blocker 时 `blockedAt` 写入 state 并结束本轮；下一条用户消息解除冻结，但 `blockers`/`blockedHash` 仍在，自审路径被拒，直到修改后的新计划、独立审查或显式忽略/取消。重启后仍保持冻结，直到用户说话。

## 升级迁移（0.7 → 0.8）

- 配置：删除 `reviewPolicy`、`autoApproveText`、`reviewProtectedPaths`、`reviewLowRiskPaths`、`reviewScopedTimeoutMs`；新增 `reviewMode`、`emptyContractSandbox`、`strictTransitions`。
- 审查：不再有审批卡、三档风险分级、按 hash 复用审查；审查由用户命令触发，默认自审，独立审查按需。
- 计划：不再要求 `- 文件：`；空契约会进入只读 EXECUTE。
- 状态：旧记录里的 `lastFindings` 会读入 `findings`；旧的 `scoped/normal` 审查档位映射为 `null`，需要重新审查。旧 EXECUTE 批准（含 base）仍有效；旧 PLAN 草稿在 `on-request` 下可直接用命令批准，在 `auto-self` 下需要先自审。
- 审批卡：旧版本没有持久化的待审批记录，升级后不需要清理。

## 已知限制

- **自审不是独立审查**：默认 `on-request` 下，用户可以不经审查直接批准；`reviewMode:"auto-self"` 只是强制自审，仍由作者自证。真正的独立检查需要用户说「独立审查」。
- **独立审查依赖 `subagents`**：部署必须提供该服务和可用的本地 `reviewProvider`（默认 `spawn`，要求 `prepareContinuable`）；`independent` 审查失败（缺失、非本地、不支持 `outputSchema`、超时）失败关闭。
- **独立审查要求可管理的只读沙箱**：`manageSandbox:false` 且部署默认沙箱不是 `read-only` 时，独立审查在启动前失败关闭，避免审查员继承可写沙箱；`strictBash:true` 时审查员也无法运行只读验证命令，只能静态阅读。
- **审查员看不到对话**：它只拿到计划正文、契约文件、cwd 和 data-fenced 的 `focus`，必须自己读工作区；每次独立审查消耗一个子代理。
- **阻断覆盖**：用户可 `忽略阻断并执行`，审计记录 `override:true`；不隐藏风险。
- **空契约**：EXECUTE 只读（依赖 `manageSandbox:true`，默认），任何写入（含 shell）都会失败；`manageSandbox:false` 时写入工具仍被拒，但 shell 不受沙箱限制。需要写文件必须列 `- 文件：`，或显式设 `emptyContractSandbox:"workspace-write"`（接受 shell 可写）。
- **只读模式会禁掉构建/测试写盘**：`manageSandbox: true` 时非 EXECUTE 的沙箱是 read-only，`npm test` 写快照/coverage 之类会失败；独立审查员同样只读，写盘类验证会记为 info 并标注“未验证”。
- **`shell` 不受契约约束**：契约只校验 `write`/`edit`/`apply_patch`/`str_replace_editor`；`bash`/`pwsh` 的写副作用只受沙箱约束。要完全封死请开 `strictBash: true`，或 deny 掉非 EXECUTE 的 shell。
- **`run_code` 不受契约约束**：EXECUTE 下 PTC 的 `run_code` 可在沙箱内写契约外路径；非 EXECUTE 下只有解析到的真实沙箱为 `read-only` 且未带 `sandbox_permissions` 才放行。
- **office/团队工具不进入契约**：`office_*` 在 EXECUTE 下仍可调用；非 EXECUTE 下 `office_convert`/`office_recalculate` 已被拒绝（`office_render` 只读可用）。`team_task_*` 的 create/update、`plugin_manager` 写操作、`create_worktree`、`schedule_*` 的 create/edit 在 EXECUTE 下仍可调用；部署应通过 `denyTools`/`denyPrefixes` 进一步收紧。
- **子代理不继承批准**：spawn/fork 的子会话只继承只读模式，父为 EXECUTE 或 OFF 时落到 RESEARCH。
- **文本触发**：条件/时序句不切换（`修订后进入执行模式` 需修订后单独发送批准）；同一句多个模式目标不切换；成对引号里的命令不执行；审查/自审/取消审查按子句精确匹配；不排队；只对根会话生效。
- **批准没有 TTL**：草稿会一直等待；`/mode` 显示待批准。建议用完 `/mode off` 或 `取消计划`。
- **状态持久化是尽力而为**：写入按会话串行，失败会显示在 `/mode` 状态里，但没有 WAL；进程被强杀时最后一次写入可能丢失。没有 `storageDomain` 时只保存在内存。
- **与 dsh-plan-mode 共存**：两者都会注入规划提示；建议二选一，或在 preset 中禁用 plan-mode。
- **权限预设读数显示 `custom`**：本插件只写 `sandbox/mode`，不改 `permission/preset`；`/mode off` 会还原沙箱但不恢复预设名。
- **审查 findings 会截断**：返回前按 20 条 × 500 字符截断（blocker 优先）；storage 的 `findings` 与 plan-review/review 的 audit 条目保留同一份截断记录，**不保留完整原文**。批准时只清 `blockers`，findings 保留并在 EXECUTE 提示中展示最多 5 条。
- **阻断后的“修改”不校验内容**：同 hash 原样重提会被拒绝；但字符级修改后的新计划在默认 `on-request` 下仍可由用户批准，不要求重新审查；插件无法判断修改是否真正解决 blocker。
- 本插件零外部依赖，`apply_patch` 的路径解析覆盖常见 Codex 补丁头；自定义补丁格式需自行确认。

## 验收状态

当前仓库单测为 `node --test --test-isolation=none`，**115 passed / 0 failed**；**未重装插件、未重启进程、未做实机验收**。以下场景需要在本机按顺序实测后才能标记通过：

| # | 场景 | 期望 |
| --- | --- | --- |
| 1 | 新会话 | RESEARCH；write 被拒 |
| 2 | `mode plan` / `进入规划模式，先看 X` / `先做 X，然后进入执行模式` | 按文本切换 |
| 3 | `等测试通过后再进入执行模式` / `不要进入执行模式` | 不切换，给提示 |
| 4 | PLAN 提交无文件计划 | 草稿成立；进入 EXECUTE 后写入与 shell 写盘失败 |
| 5 | 自审 blocker | 本轮结束；`修改`/`忽略阻断并执行`/`独立审查`/`取消计划` 均可选；再次自审被拒 |
| 6 | PLAN `独立审查` | 独立审查员运行，停留 PLAN |
| 7 | 批准 | 仅 `进入执行模式`/`/mode execute` 生效 |
| 8 | REVIEW 自审 blocker | `回到规划` 生效，REVIEW→PLAN；不能靠再次自审清零 |
| 9 | `/mode off` | 沙箱还原、job 回收、终端关闭 |
| 10 | 重启/fork/子代理 | 模式恢复；fork 回 RESEARCH；子代理只读、不继承批准；OFF 父会话的子代理落到 RESEARCH |
| 11 | `进入审查模式。独立审查` | 切到 REVIEW 并显示“待处理审查：独立审查”；独立审查正常启动 |
| 12 | 报告句里的引用命令 | 引号内的模式/审查命令不触发；去掉引号单独发送才执行 |
| 13 | 独立审查失败后 `取消审查` | pending 清除，随后可单独批准；在途审查员被 dispose 且保持只读 |
| 14 | 审查中 `/mode off` | 审查员不被置 OFF/还原可写；可立即重新进入；在途结果丢弃 |

## 卸载

```bash
# 一条命令移除依赖并取消选中
dsh plugin --profile <profile> remove dsh-riper5

# 校验：应无 riper5 输出
dsh --profile <profile> --dump-config | grep -n riper5
```

用 Plugins 页卸载时选择 Remove。需要彻底清理时，可再删除会话状态目录 `~/.dsh/storages/riper5/`（可选；删除后这些会话回到 RESEARCH）。

## 本次修复（未发布）

- **文本意图**：模式切换前先剥离成对引用；`进入审查模式。独立审查` 先切模式、再按子句记录独立请求；自审/独立审查/取消审查改为子句精确匹配；新增 `取消审查`。条件/时序句（含 `修订后进入执行模式`）仍不自动批准。
- **审查生命周期**：独立审查登记 activation 与 generation；`/mode off`/`取消审查` 会 dispose 审查员、递增 generation、丢弃在途结果；审查员子会话不再被置 OFF 或还原可写沙箱；取消后可重新进入。
- **阻断完整性**：blockers 存在时拒绝自审清零；`blockedHash` 跨模式保留，计划阻断下拒绝同 hash 原样重提；实现阻断允许重新规划；override 记录 hash/files。
- **通知与审计**：审查完成替换旧的请求 notice；plan-review/review 的 audit 条目保留 compact findings；批准只清 blockers、保留 findings，EXECUTE 提示展示最多 5 条。
- **边界**：`childInheritedMode("OFF")` 落到 RESEARCH；`manageSandbox:false` 且默认沙箱非只读时独立审查失败关闭；审查员 deny 补齐 `present`/`todo_write`/`create_goal`/`update_goal`/`working_directory`；非 EXECUTE 拒绝 `office_convert`/`office_recalculate`。

## 0.8.0 变更（2026-12-07）

- **对话式流转**：删除审批卡与 `userQuestions` 依赖；批准只由 `进入执行模式`/`/mode execute`/`批准执行`/`按规划执行` 完成，不认 `同意/可以/批准`。
- **转场矩阵**：`RESEARCH→INNOVATE/PLAN`、`INNOVATE→RESEARCH/PLAN`、`PLAN→RESEARCH/INNOVATE/EXECUTE`、`EXECUTE→PLAN/REVIEW`、`REVIEW→PLAN/EXECUTE`、任意→OFF、OFF→RESEARCH；`strictTransitions` 可关。`REVIEW→EXECUTE` 在无阻断时复用上次契约。
- **口语化触发**：支持 `mode plan`、`进入规划模式，先看 X`、`先做 X，然后进入执行模式`；条件/否定/代码/引用/多目标守卫。
- **审查默认自审**：`reviewMode:"on-request"`（默认）由用户命令触发；`auto-self` 要求提交后先自审。删除三档风险分级、路径配置与 hash 复用。
- **两阶段自审**：`propose_plan` 只存草稿；`review_plan` 单独提交 `basis/findings`；`submit_review` 同名双路径。
- **阻断冻结**：blocker 触发 `concludeTurn` + `blockedAt`，下一条用户消息解除；不再自动清 planId 或自动回退。
- **无文件契约**：计划不要求 `- 文件：`；空契约 EXECUTE 只读（`emptyContractSandbox` 可放宽）。
- 清理 `classifyReviewRisk`、`shouldReviewPlan`、`lastReviewed*`、`pendingChoice`。

## 0.7.4 变更（2026-12-07）

- 三档审查（independent/scoped/normal）、scoped reviewer、normal 审批标注（已在 0.8.0 移除）。
