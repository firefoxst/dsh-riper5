# dsh-riper5

把 RIPER-5 做成 **会话级状态机** 的 DeepSeek Harness 插件：用三道闸门约束模型和工具，而不是只在系统提示里“请遵守”。

| 闸门 | 位置 | 作用 |
| --- | --- | --- |
| 沙箱闸 | `sandbox/mode` 会话事件 | 只有 EXECUTE 拥有可写沙箱；其余模式只读（EXECUTE 启动的后台任务保留启动时的沙箱） |
| 工具闸 | `ctx.tools.guard` | 非 EXECUTE 拒绝写入/计划/提权类工具；EXECUTE 按契约白名单放行 |
| 系统提示闸 | `systemPrompt.section`（order = `PLAN_POLICY`） | 注入当前模式职责、契约文件、阻塞项与输出格式 |

状态保存在 Harness 的 storage domain（`ctx.storageDomain`，`per-record` 布局：每个会话一个文档 `~/.dsh/storages/riper5/sessions/<会话id>.json`），读取是内存同步、写入是持久化的，因此 **reconnect / resume / restart 后模式仍在**；**fork 是新的会话 id，没有继承记录，自然作废继承的批准**。

> **为什么不再写会话事件**：DSH 的读路径遇到不认识的事件类型会拒绝重建整个会话（"contains event type ... unknown to this harness"），除非信封带 `ignorable: true`，而 `Session.append()` 没有设置该标记的入口——插件写自定义事件会让会话历史彻底打不开。状态因此改为 storage domain；`sandbox/mode` 仍然写会话事件，因为那是 Harness 原生类型。

## 会话视图（已移除）

旧版本注册过一个 `riperMode` 投影并向客户端暴露 wire 视图（模式卡片）；由于投影只能从会话日志折叠，而插件不再写自定义事件，该投影已移除。当前部署没有客户端消费它，功能不受影响；需要展示模式时请读 `/mode` 命令输出。

## 模式

| 模式 | 沙箱 | 允许做什么 |
| --- | --- | --- |
| `RESEARCH`（默认） | read-only | 只读调查，输出事实与未知项 |
| `INNOVATE` | read-only | 多方案比较，等用户选择 |
| `PLAN` | read-only | 写计划、调用 `propose_plan`；按契约风险做三档审查，再等人工批准 |
| `EXECUTE` | workspace-write（可配置） | 只修改契约文件，按计划实施 |
| `REVIEW` | read-only | 调用 `submit_review` 按档位核验；低风险不启独立 reviewer |
| `OFF` | 还原 engage 前的模式 | 插件不干预（保留 denyTools/denyPrefixes） |

`/mode off` 会还原 engage 时的沙箱模式、终止本会话及其子代理所属的后台任务（不碰无主任务），并关闭对应终端。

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

装完还要**启用一次**：`dsh plugin add` 只把包写进 profile 的 `dependencies`，不会写 `dsh.profile.bundles`。打开对应 surface 的 **Plugins** 页，找到 “RIPER-5 session protocol”，启用后重启进程。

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

`web` profile 的 standard preset 自带 `dsh-plan-mode`，它与本插件都会注入规划提示与审批卡。只要不主动启用 plan-mode，两者互不干扰；若要在同一会话里并用，建议二选一：按 DSH 文档覆盖 `preset-standard` 声明，移除其中的 `planning` 组。

### 历史部署（已废弃）

早期用 `@local/dsh-riper5-bundle` + 绝对 file URL + `apply-to-erp.ps1` 复制到固定目录的部署方式与机器绑定，已不再使用，仓库内也不保留这类配置。旧会话状态仍在 `~/.dsh/storages/riper5/sessions/`，升级后照常恢复。

## 配置

```yaml
- insert:
    - id: riper5
      name: dsh-riper5
      config:
        manageSandbox: true       # 写 sandbox/mode 事件，让沙箱与模式一致
        strictBash: false         # true = 非 EXECUTE 模式完全禁用 bash
        executeMode: workspace-write  # 或 "restore"：EXECUTE 沿用 engage 前的沙箱
        autoApproveText: true     # 审批中用户整句说“同意/可以/按规划执行”即视为批准
        textModeSwitch: true      # 整句「进入规划/执行/审查模式」直接切换模式并开始该模式的工作
        reviewProvider: spawn     # 独立审查用的 subagent provider；fork 默认被拒
        reviewTimeoutMs: 600000   # 完整独立审查超时（毫秒）
        reviewPolicy: risk        # risk = 三档分级；always = 全部完整独立审查
        reviewProtectedPaths: [auth/, security/, migrations/, package.json, lib/index.js, lib/protocol.js, lib/review.js, lib/state.js]  # 命中即独立
        reviewLowRiskPaths: [docs/, test/, tests/, locale/, "*.md", "*.txt"]  # 全部命中才 normal
        reviewScopedTimeoutMs: 180000  # 轻量独立审查超时（毫秒）
        reviewAgentPreset: null   # 可选：审查员 agent preset（要求 spawn 类 provider）
        reviewAgentOptions: null  # 可选：{ provider, model, reasoningEffort, maxTokens }；provider 必须等于 reviewProvider
        allowContextInheritingReviewer: false  # 是否允许 fork 类 provider 当审查员
        denyTools: []             # 任何模式下都拒绝的工具名
        denyPrefixes: []          # 任何模式下都拒绝的工具名前缀
        shellTools: ["bash", "pwsh", "powershell", "shell"]  # 统一处理提权与 strictBash
        mcpReadOnlyTools: []      # read-only 模式可用的 MCP 工具名或前缀（如 "mcp__search*"）
        revokeRunningWork: true   # 离开 EXECUTE 时终止本会话与子代理的 job 并关闭其终端
```

未知配置键会在加载时报错，避免拼写错误静默关闸。`reviewAgentOptions.provider` 必须与 `reviewProvider` 一致，避免用 agentOptions 绕开独立检查。独立审查还需要部署提供 `subagents` 服务。`reviewPolicy:"risk"`（默认）按契约路径分级：保护路径/工作区外/未知/超限 → `independent`，普通源码 → `scoped`，全部文档/测试/locale → `normal`；`always` 恢复全部完整独立审查。`independent`/`scoped` 审查失败一律失败关闭；`normal` 不启 reviewer，审批卡会明确标注“未经独立审查”。

## 使用

```text
/mode               显示当前模式、planId、契约文件、沙箱
/mode research      切换模式（也支持 研究/创新/规划/执行/评审/关闭，大小写不敏感）
/mode execute       有草稿时批准草稿并进入 EXECUTE；否则提示先在 PLAN 提交计划
/mode review        只能从 EXECUTE 进入
/mode off           退出并还原
```

切模式有两个入口：`/mode` 命令，或整句发送下面几句（只认整句、去句末标点，不做子串匹配；可用 `textModeSwitch: false` 关闭）：

- `进入研究模式` / `进入创新模式`：切到对应只读模式，本回合按该模式职责工作；
- `进入规划模式`：切到 PLAN，本回合开始规划并调用 `propose_plan`；
- `进入执行模式`：已有草稿计划（提交后被取消审批或选择“继续完善”留下的那条）时视为批准，立即进入 EXECUTE；没有草稿则只写提示、不切换；
- `进入审查模式`：仅从 EXECUTE 可进，进入后本回合调用 `submit_review`；
- `退出`：等同 `/mode off`，还原沙箱、终止本会话后台任务并关闭终端。

近似整句（如「进入规划模式。再改一下插件」）不会切换，但会在状态里留下提示，告诉用户单独发送该句或执行 `/mode`；精确整句的行为不变。

审批卡片等待期间直接回复“同意/可以/按规划执行”视为批准（`autoApproveText`）；审批卡打开时上述几句不生效，避免抢答。

### PLAN：`propose_plan`

计划必须是 markdown，且满足：

1. `# 标题` 开头；
2. 有非空的 `## 目标`、`## 步骤`、`## 验证方式` 段；
3. `## 步骤` 内是从 `1` 开始的连续编号列表（不能跳号）；
4. 待改文件写成 `- 文件：相对或绝对路径` 行（支持反引号，一行多个用顿号分隔）；可以写在该步骤下方，也可以集中放在可选的 `[更改规划]` 段，两处都写时取并集；
5. 文件行只能出现在 `## 步骤` 或 `[更改规划]` 段；代码围栏里的示例不会被当成契约或步骤。

校验通过后**不会立刻弹人工审批**：插件先按契约文件与 base 做确定性分级。`independent` 启动完整独立审查员，`scoped` 启动限定契约/计划/验证的轻量独立审查员，`normal` 不启 reviewer；审查结果只读 `findings`。任一 `blocker` 把审查结果写入 storage 记录的 `lastFindings` 与 `audit`，并作为工具错误退回，计划不会进入人工审批；没有 blocker 才把计划写入 storage 记录（含文件列表、sha256 摘要和计划正文）并弹出审批：**Approve** 后立即进入 EXECUTE；**Keep planning** 把反馈作为结构化工具结果交还给模型继续修订。批准自批准时刻起长期有效，直到离开 EXECUTE、`/mode off` 或重新提交计划。审查复用按 **正文 hash + 档位 + base** 判断，三者任一变化都会重新审查；模型不能传参数选择档位或关闭审查。

审查员被要求只读、不得改文件、不得再委派，也不得调用 `propose_plan` / `submit_review`；父代理不能自己填写审查结论。`independent`/`scoped` 审查失败、超时、provider 不支持结构化输出时**计划不会进入人工审批**（失败关闭）；`normal` 不走 reviewer，审批卡会明确标注“低风险、未独立审查”。`submit_review` 同样按档位执行，`independent`/`scoped` 失败关闭。

仓库根的 `AGENTS.md` 记录了上下文预算纪律（只读片段、精确 Inspect、批量 `run_code`、会话卫生），用于压低同一任务消耗的 token；它只约束工作方式，不改变本插件的闸门。

### EXECUTE：契约白名单

`write` / `edit` 按 `file_path`、`str_replace_editor` 按 `path`、`apply_patch` 按补丁头（`*** Add File:`、`*** Update File:`、`*** Delete File:`、`*** Move to:`）解析目标路径，与契约文件做 **绝对路径规范化后的精确匹配**（Windows 大小写不敏感）；越界或解析不出路径都会 fail-closed 拒绝。契约在提交计划时记录基准目录 `base`：声明文件按 `base` 解析、候选路径按当前 cwd 解析，因此批准后 `cd` 不会把同一相对路径指向别的文件。`shell`（bash/pwsh/powershell）与 `run_code` 的非只读副作用不在契约内（见“已知限制”），但非 EXECUTE 模式会拒绝任何 shell/`run_code` 的 `sandbox_permissions`，`strictBash` 也覆盖全部 shell；`terminal_list`/`terminal_read` 和 `mcpReadOnlyTools` 白名单在只读模式可用。契约只锁路径、不锁内容；契约含工作区外文件时，审批卡会提示“EXECUTE 沙箱为 workspace-write，写入可能需要宿主提权审批”。

### REVIEW：`submit_review`

- 你不再传 `conclusion` / `findings`；调用 `submit_review`（可选 `focus`）会按契约档位处理：`independent`/`scoped` 启动全新的独立审查员，`normal` 不启动 reviewer，只记录“低风险未独立审查”；
- 每条 finding 必须有 `evidence`（命令输出或 `文件:行`），`severity` 为 `info|warning|blocker`；
- 任一 blocker：记录审查结果（storage 记录里的审计条目）后回到 PLAN 并作废 planId，返回 `accepted:false`、待修清单和审查员信息；
- 无 blocker：插件按审查员的 blocker 计算结论为 `实施与规划完全匹配`，会话保持 REVIEW 只读；
- 计划正文保存在会话的 storage 记录里；没有正文时 `submit_review` 失败关闭，需重新走 PLAN→EXECUTE。

## 生命周期

- **初始化**：会话第一次 `agent/pre-step` 时写入初始状态（默认 RESEARCH），并记录 engage 前的沙箱模式（`sandboxBefore`）。放在 pre-step 而不是 `agent/created`，是为了和 permission-presets 的初始化顺序解耦。
- **持久化**：每次状态变更同步更新内存，并按会话串行排入 `storageDomain` 的写入链（`~/.dsh/storages/riper5/sessions/`）；`lastReviewedHash`、`lastFindings`、`notice` 都在记录里。写入失败会在 `/mode` 状态里显示；没有 `storageDomain` 服务时降级为仅内存，重启后回到 RESEARCH（只读，不会放开闸门）。
- **变更时机**：切模式立即生效；turn 正在进行时 `/mode` 命令会被拒绝并提示“本步结束后再切”（0.6.0 移除了 pending 排队）；文本触发不经过该检查，见“使用”。
- **子代理**：子会话只继承父会话的只读模式（父为 EXECUTE 时落到 RESEARCH），**不继承 `planId`/`planApproved`/`contract`**，因此 spawn 或 fork 出来的会话都不能直接写父会话的契约文件；父代理一旦降级为只读模式，存活子代理被钉为只读并清空它们的 planId。
- **fork**：fork 产物是新的会话 id，seeded fork 按新根处理并回到 RESEARCH；即使万一存在带批准的记录（`isSeeded===true`），EXECUTE 也会降为 PLAN 并清空 planId/契约。空 seed 的 fork 会按子会话处理，但仍只读且不继承批准。

## 验收状态

| # | 场景 | 期望 | 状态 |
| --- | --- | --- | --- |
| 1 | 新会话 | 模式 RESEARCH；`write` 被拒；磁盘无文件 | ✅ 实测 |
| 2 | RESEARCH 下 bash | 写文件失败（沙箱只读，bwrap `--ro-bind / /`） | ✅ 实测 |
| 3 | 系统提示闸 | 注入 `## RIPER-5 会话协议（当前模式：…）` | ◑ 部分（重启前 ✅；2026-11-25 12:55:25 整进程重启后本会话未注入，疑时序问题，见日志“观察”） |
| 4 | 批准计划后 | 立即进入 EXECUTE，沙箱 workspace-write | ✅ 实测（2026-11-25，planId `riper-039e25417029-mwvj6qm3`） |
| 5 | EXECUTE 写契约外文件 | 被拒并说明原因 | ⏳ 待重启后复测 |
| 6 | 无 planId 时 `/mode execute` | 拒绝 | ⏳ 待重启后复测 |
| 7 | REVIEW 下 write | 被拒 | ⏳ 待重启后复测 |
| 8 | 重连/恢复会话 | 模式保持 | ✅ 实测（2026-11-25 12:55:25 整进程重启后仍为 PLAN，`write` 被按 PLAN 拒绝） |
| 9 | fork 会话 | planId 作废 | ⏳ 待重启后复测 |
| 10 | 子代理 | 继承只读模式；不继承批准/契约；父降级后只读 | ⏳ 待重启后复测 |
| 11 | `/mode off` | 沙箱还原（含 danger-full-access） | ◑ 部分（2026-11-25：job 已回收、沙箱还原为 workspace-write 已实测；`danger-full-access` 起点未测，终端回收因本部署无 PTY 后端未验） |
| 12 | `node --test`（受限沙箱用 `--test-isolation=none`） | 协议、闸门、状态、审查、配置、修复脚本、接线测试全绿 | ✅ 95/95（工作区，2026-12-07） |
| 13 | 计划含 blocker | 独立审查员先否决；不弹人工审批；无计划记录 | ✅ 实测（2026-11-25 连续 5 次提交各被判 1 个 blocker：`propose_plan` 抛“独立审查未通过”，未进入人工审批、未生成 planId） |
| 14 | 实施审查 | `submit_review` 启动新审查员；父代理不能传结论/findings | ⏳ 待重启后复测 |
| 15 | 审查员越权 | 审查员调用 subagent/workflow/写入工具/propose_plan/submit_review 被拒 | ⏳ 待重启后复测 |
| 16 | 逐句切模式 | “进入规划模式。再给方案”识别为 PLAN | ⏳ 待重启后复测 |
| 17 | pwsh 提权 | 非 EXECUTE 带 `sandbox_permissions` 被拒 | ✅ 实测（2026-11-25：PLAN 下 `pwsh` + `danger-full-access` 被拒，原文“… pwsh 的 sandbox_permissions 提权参数在此模式被拒绝”） |
| 18 | storage 重启恢复 | 切换 PLAN 后重启仍为 PLAN；失败时状态显示仅内存/写入失败 | ✅ 实测（2026-11-25：重启后 storage 仍 `mode=PLAN` 且闸门按 PLAN 拦截，模式来自磁盘记录） |
| 19 | Keep planning | 返回结构化 `approved:false` 与 feedback | ⏳ 待重启后复测 |
| 20 | 批准不再过期（0.5.0） | 批准后在会话内长期有效，仅离开 EXECUTE / `/mode off` / 重新提计划才作废 | ✅ 实测（2026-11-25 16:59:53：批准后 64 分钟仍成功写入契约文件；原 30 分钟窗口本应已于 16:25:14 截止） |

4–11、13–19 需重启 `dsh web` 后按顺序复测，实测记录（命令、输出、时间）保存在本机 `.riper5-work/record/acceptance-log.md`（含真实路径，不入库）；未实测前不得声称通过。

**2026-11-25 轮次**：同一份代码经 `@local/dsh-riper5-bundle` 装进 `desktop` profile 后按 11 项清单复测（EXECUTE → OFF，中途一次整进程重启），逐项命令、输出与结论见本机验收记录同轮次（不入库）。实测通过：第 4、8、12、13、17、18 项；部分通过：第 3、11 项（说明见日志“观察”）；未执行：第 16、19 项。未实测前不打 ✅。

**2026-12-05 轮次（0.7.2）**：只跑仓库单测（75 passed / 0 failed）与仓库内脚本检查；未重装插件、未重启进程。上表第 3、5、6、7、9、10、14、15、16、19 项仍为未复测，不得声称通过。

**2026-12-07 轮次（0.7.3）**：在 DSH 0.2.2-rc.5 上只跑仓库单测与静态检查；未重装插件、未重启进程。上表实机项仍不得声称通过。

**2026-12-07 轮次（0.7.4）**：只跑仓库单测与静态检查；未重装、未重启。新增的三档审查、scoped reviewer、normal 审批标注均未实机复测，不得声称通过。

## 与规划（PLAN-v2）的偏差

- 增加 `OFF` 模式：规划里的五模式枚举无法表达“退出插件”，而 `/mode off` 必须有落点。
- **已移除（0.5.0）**：`planId` 仍带创建时间戳（仅用于唯一性与可读性），但不再有任何过期机制；原 `planTtlMs` 配置键一并删除——部署配置里若仍写着它，加载时会报“未知键”。
- 审批使用独立 `AbortController` 而不是 userQuestions 的 `intent`，并额外支持“文字同意”通道；没有注册 presenters，因此不生成专属工具卡片。
- `blockers` / `conclusion` 跨模式变更保留，直到下一次 `propose_plan` 覆盖；规划只要求“记录并回到 PLAN”。
- 状态记录额外携带 `planApproved`（恢复批准与 `/mode execute` 校验必需）。
- `propose_plan` / `submit_review` 只在各自模式注册，别的模式调用得到“工具不存在”，而不是规划 §4.1 的“报错并提示当前模式”；这样模型在只读模式不会看到写入工具。
- `run_code` 比规划 M2 更严：非 EXECUTE 时只要解析到的沙箱不是 `read-only` 就拒绝（此前只拒 `danger-full-access`）。
- 状态记录带 `reviewOf.files`、`planText`、`reviewer`，使 review 绑定 planId/hash，并让实施审查拿到计划正文与审查员身份。
- 独立审查是新增的门禁：`propose_plan` 在人工审批前按契约风险分级，`independent`/`scoped` 都会启动全新 reviewer，`normal` 只走人工审批；`submit_review` 不再接受父代理的 `conclusion`/`findings`；blocker 一票否决。
- 审计（计划审查结论、批准来源 `source: card|text` 与 `messageId`）写在状态记录的 `audit` 数组里（上限 20 条），不再写 `riper/plan-review`、`riper/approval` 会话事件。

## 数据与升级

- 状态文件：`~/.dsh/storages/riper5/sessions/<会话id>.json`（storage domain，域版本 1，`per-record` 布局）。0.4.0 新增 `pending`、`approvedAt`、`lastFindings`、`lastReviewKind`、`notice`、`updatedAt`；`normalizeState` 给旧记录补默认值，域版本保持 1。0.5.0 移除 `approvedAt`（批准不再按时间失效）：旧记录里的该字段会被 `normalizeState` 丢弃，不影响已有批准的有效性；域版本仍为 1。0.6.0 移除 `pending` 与 `autoSwitch`（切模式立即生效、不再只认 `/mode`），新增 `planSubmissions`（只审首版）。0.7.2 移除 `planSubmissions`，新增 `lastReviewedHash`（按正文哈希审查）；旧记录缺该字段时按 null 处理。0.7.3 给 contract 增加 `base`：**旧记录没有 base 的批准/草稿在加载时作废**（`normalizeContract` 返回 null，`hasApprovedPlan`/`hasDraftPlan` 为 false），必须重新 `propose_plan`；这是关闭 `cd` 重定向的迁移代价。0.7.4 新增 `lastReviewScope`/`lastReviewedBase`：旧记录缺这两个字段时审查复用失效，必须按当前档位重新审查。
- 从 0.2.0 升级：旧会话日志里的 `riper/*` 事件不再被读取，升级后这些会话回到 RESEARCH（只读）。**如果旧日志里的 `riper/*` 事件缺少 `ignorable: true`，DSH 会拒绝打开整个会话**；修复办法是给这些事件补上该标记（本仓库另附 `tools/repair-session-log.mjs`，见下），或直接删掉这些事件行不可取（会破坏 seq 连续性）。0.4.0 不写任何 `riper/*` 事件，只写 Harness 原生 `sandbox/mode`。
- 存储记录损坏只会让该会话回到 RESEARCH：记录 schema 用宽容的 `parse`，坏记录不会拖垮整个域。

```bash
# 查找并修复被旧版本写坏的会话日志（先 dry-run，再 --apply；会自动备份原文件）
node tools/repair-session-log.mjs "<DSH_HOME>/sessions/<project>/<session-id>/session.v4.jsonl.zstd"
node tools/repair-session-log.mjs "<DSH_HOME>/sessions/<project>/<session-id>/session.v4.jsonl.zstd" --apply
```

## 已知限制

- **独立审查依赖 `subagents`**：部署必须提供 `subagents` 服务和可用的本地 `reviewProvider`（默认 `spawn`，要求 `prepareContinuable`）；外部 provider 会被拒绝。`independent`/`scoped` 审查失败（缺失、非本地、不支持 `outputSchema`、超时）失败关闭；`normal` 不启 reviewer，审批卡标注“低风险、未独立审查”。`fork` 会继承父上下文，默认被拒；`allowContextInheritingReviewer: true` 只应在明确接受“非独立”时使用。
- **审查员看不到对话**：它只拿到计划正文、契约文件、cwd 和 data-fenced 的 `focus`，必须自己读工作区；因此审查质量取决于仓库可读性，且每次审查都会消耗一个子代理。`reviewTimeoutMs` 默认 10 分钟；`scoped` 使用 `reviewScopedTimeoutMs`（默认 3 分钟）和更窄的提示，但没有 DSH 级硬步数上限，属于软预算。
- **风险分级是启发式**：`reviewProtectedPaths`/`reviewLowRiskPaths` 只做规范化后的路径匹配；未知/工作区外/超限会升为 `independent`，但路径伪装或内容级风险仍可能漏判。`normal` 只适用于文档/测试/locale，且保留人工审批；需要绝对保守时设 `reviewPolicy:"always"`。
- **审查员只读但仍有读权限**：它继承会话的沙箱/文件策略；请用只读或最小权限运行审查，避免把秘密文件暴露给不需要的 reviewer。
- **`shell` 不受契约约束**：契约只校验 `write`/`edit`/`apply_patch`/`str_replace_editor`；`bash`/`pwsh`/`powershell` 的写副作用不在契约内（只受沙箱约束）。RESEARCH 下只读来自沙箱；`manageSandbox:false` 或沙箱本身可写时 shell 重定向仍可能落盘。要完全封死请开 `strictBash: true`，或让部署 deny 掉非 EXECUTE 的 shell。
- **`run_code` 不受契约约束**：EXECUTE 下 PTC 的 `run_code` 可在 workspace-write 沙箱内写契约外路径；契约只覆盖 `write`/`edit`/`apply_patch`/`str_replace_editor`。非 EXECUTE 下只有解析到的真实沙箱为 `read-only` 且未带 `sandbox_permissions` 才放行；`danger-full-access` 与可写沙箱一律拒绝。需要严格锁定时用 `denyTools` 关掉它，或不用 PTC 执行器。
- **office/团队工具不进入契约**：`office_render/convert/recalculate`、`team_task_create/update` 以及 `plugin_manager`/`create_worktree`/`schedule_*` 在 EXECUTE 下仍可调用；它们不是文件路径契约能表达的写操作，部署应通过 `denyTools`/`denyPrefixes` 收紧。审查员侧已在工具预过滤中拒绝这些工具。
- **子代理不继承批准**：spawn/fork 的子会话只继承只读模式，父为 EXECUTE 时落到 RESEARCH；这是 0.7.3 的安全收紧，子代理不能代写父会话的契约文件。空 seed 的 fork 无法与普通子会话区分，按子会话处理，但仍只读、不继承批准。
- **旧契约作废**：0.7.2 及更早的状态记录没有 `base`，升级后旧 EXECUTE 批准与 PLAN 草稿不再有效，需要重新 `propose_plan`；不做静默回填。
- **契约只锁路径、不锁内容**：批准的是文件名清单，同文件内的任意改动（含整体重写）不会被拦，也没有内容哈希。
- **只读模式会禁掉构建/测试写盘**：`manageSandbox: true` 时非 EXECUTE 的沙箱是 read-only，`npm test` 写快照/coverage 之类会失败；需要时用 `/mode off` 或关掉 `manageSandbox`。独立审查员同样在只读沙箱里运行，写盘类验证无法执行，会记为 `info` 并标注“未验证”。
- **契约含工作区外路径**：EXECUTE 沙箱为 `workspace-write`，写工作区外文件仍需宿主提权审批；审批卡会提前提示。
- **状态持久化是尽力而为**：写入按会话串行、失败会显示在 `/mode` 状态里，但没有 WAL；进程被强杀时最后一次写入可能丢失。没有 `storageDomain` 时只保存在内存，重启回到 RESEARCH（只读）。
- **storageDomain 挂载顺序**：插件在 apply 时通过 `inner.get("storageDomain")` 读取该服务；若部署把 storage-domain 排在插件之后挂载，本次进程只保留内存状态（重启回 RESEARCH）。部署应保证 storage-domain 在插件之前挂载。
- **`terminal_list`/`terminal_read` 与 `mcpReadOnlyTools` 白名单**：只读模式可读，`terminal_open/send/signal/close` 仍被拒绝；MCP 默认全拒，白名单需显式配置。
- **`revokeRunningWork`**：默认 true，离开 EXECUTE 时终止本会话与子代理所属的 job 并关闭对应终端；设为 false 会保留已运行进程，闸门只约束之后的调用。
- **REVIEW 入口限制**：REVIEW 只能从 EXECUTE 进入；插件激活前完成的历史工作无法直接 `submit_review`，只能先走一遍 PLAN→EXECUTE 或以对话形式审查。
- **激活前的存活任务**：工具围栏只约束之后的调用；插件热加载或会话恢复前已在运行的 background job / 终端不会被自动终止，需要 `/mode off` 或手工停止。
- **与 dsh-plan-mode 共存**：web profile 的 preset-standard 同时启用了 `dsh-plan-mode`，两者都会注入提示和审批卡片；建议部署时二选一，或在 preset 中禁用 plan-mode。
- **权限预设读数显示 `custom`**：本插件只写 `sandbox/mode`，不改 `permission/preset`，因此 GUI 的权限预设会显示为自定义；`/mode off` 会还原沙箱但不恢复预设名。
- 计划契约是“文件级”而非符号级：同文件内的越界修改不会被拦截。
- **文本触发不排队**：命中三句时在消息入队阶段直接切换，绕过 `/mode` 的“turn 进行中拒绝切换”检查；turn 正在执行时收到这类消息会在下一步生效，沙箱随之变化，没有排队机制。
- **文本触发只对根会话生效**：普通子代理会话里发同样的句子不会切换；seeded fork 按根处理。
- **草稿计划的文本批准跳过审批卡**：`进入执行模式` 命中草稿时直接写批准审计并进入 EXECUTE，不再弹卡片；草稿沿用提交时的审查档位与记录。
- **`退出` 是通用词**：只有整句仅为「退出」（允许句末标点）才触发关闭；带其他文字（如“退出这个目录”）一律当普通消息。
- **审查 findings 会截断**：返回父会话前按 20 条 × 500 字符截断（blocker 优先），完整内容只保留在 storage 的 `lastFindings` 与 `audit` 里。
- 本插件零外部依赖，`apply_patch` 的路径解析覆盖常见 Codex 补丁头；自定义补丁格式需自行确认。

## 卸载

```bash
# 一条命令移除依赖并取消选中
dsh plugin --profile <profile> remove dsh-riper5

# 校验：应无 riper5 输出
dsh --profile <profile> --dump-config | grep -n riper5
```

用 Plugins 页卸载时选择 Remove。需要彻底清理时，可再删除会话状态目录 `~/.dsh/storages/riper5/`（可选；删除后这些会话回到 RESEARCH）。

## 0.7.4 变更（2026-12-07）

- 新增三档审查：`independent`（保护路径/工作区外/未知/超限）、`scoped`（普通源码，限定契约/计划/验证，`reviewScopedTimeoutMs` 默认 3 分钟）、`normal`（仅文档/测试/locale，不启 reviewer，人工审批）。
- 分级由插件按**规范化后的契约路径**确定性计算；`test/../lib/index.js` 这类路径会先归一化为 `lib/index.js` 再匹配保护规则；模型不能传参选择档位。
- 高风险和 scoped 审查失败改为失败关闭；`normal` 审批卡标注“低风险、未独立审查”；`reviewPolicy:"always"` 可恢复全部完整独立审查。
- 审查复用按 **hash + 档位 + base**；旧记录缺 `lastReviewScope`/`lastReviewedBase` 时重新审查；`submit_review` 按档位执行。
- 新增 `reviewPolicy`、`reviewProtectedPaths`、`reviewLowRiskPaths`、`reviewScopedTimeoutMs` 配置；README/locale 同步。仓库单测 95 passed。

## 0.7.3 变更（2026-12-07）

- 子代理树改用 DSH 的 `session.header.parentSession`/`origin` 判定，不再依赖不存在的 `agent.parentAgent`；spawn/fork 子会话只继承只读模式，**不继承 `planId`/`planApproved`/`contract`**，EXECUTE 子代理落到 RESEARCH。
- 契约新增 `base`（提交计划时的有效目录），声明文件按 base 解析、候选路径按当前 cwd 解析，`cd` 后不能再写批准外文件；旧记录无 base 的批准/草稿在加载时作废。
- 非 EXECUTE 拒绝 `run_code` 的 `sandbox_permissions`；blocker 否决计划时清空旧草稿的 planId/contract；离开 EXECUTE 时回收本会话 job（只回收 `owner` 匹配的任务，不碰无主任务）。
- `str_replace_editor` 纳入写入工具（`view` 除外），`team_task_*` 纳入 EXECUTE-only；审查员预过滤补上 workflow/plugin_manager/terminal 写操作/office/团队工具/`sandbox_permissions`，并要求本地 `reviewProvider`；`focus` 改为独立围栏的数据块。
- 新增 `engines.dsh` 版本闸；README 校正独立审查失败语义、`cd`、desktop CLI 等与实现冲突的段落；详情页改为 README 回退（删除未引用的 `docs/DETAIL.md`/`docs/preview.svg`）。仓库单测 89 passed。

## 0.7.2 变更（2026-12-05）

- 修复 `tools/repair-session-log.mjs` 的参数解析：单文件调用不再退化为全目录扫描，新增 `--help`；脚本导出 `parseArgs`/`repairText` 并带单测。
- `/mode execute` 现在会批准已存在的草稿计划（`hasDraftPlan`），与文本通道共用 `approveDraft`；无提问通道时的报错改为可行路径。
- 契约路径改按 `workingDirectory.get(session)` 的有效目录解析，回退 `session.header.cwd`；**0.7.3 修正**：该说法只在 cwd 不变时成立，0.7.3 起契约记录 `base`，`cd` 不再改变契约指向。
- 独立审查改为按计划正文哈希：已通过审查的同一正文跳过复审，正文变化或上次被 blocker 否决则重新审查；删除 `propose_plan` 的 `review` 参数，模型无法自行关闭审查。
- 审查员提示词围栏按哈希生成并避开正文中的闭合标记；只读沙箱无法执行的写盘类验证记为 `info`。
- 文本批准的提示改为在进入 EXECUTE 之后写入；近似整句（如“进入规划模式。改插件”）会给出 `/mode` 提示而不是静默。
- 清理死常量、不可达的 OFF 分支与恒真判断；新增配置/修复脚本/哈希审查/围栏/近似文本单测（75 passed）。

## 本机迁移记录（2026-11-26）

- 包结构：`package.json` 增加 `dsh.bundle.patch`；补丁层改为自引用包名，不再包含绝对 file URL；新增 `locale/` 与 `icon.svg`。
- 单元测试：`node --test --test-isolation=none` → 75 passed / 0 failed（受限沙箱跑法，2026-12-05）。
- 本机 `desktop` profile：移除旧 `@local/dsh-riper5-bundle` 后，从本地目录安装 `dsh-riper5@0.7.0`，`list_plugins` 中 `riper5` 行为 `enabled / active`，说明自引用包名可解析。
- 2026-11-26：改钉 GitHub 源 `github:firefoxst/dsh-riper5#473d515`，pnpm 从 codeload tarball 落地，`node_modules/dsh-riper5` 是真实目录、版本 0.7.0（不再是 link）。CLI 安装未自动选中 bundle，需在 Plugins 页启用。
- 2026-11-26 验证：`desktop` profile 启用后 `/mode` 返回 `RESEARCH`、`状态存储：持久化`、`沙箱：read-only（engage 前：workspace-write）`；同一会话在浏览器 GUI 里打开同样生效（浏览器视图仍属 `desktop` profile）。
- Windows 机器：`desktop` 已验证；本机 `web` profile **未安装**（`profiles/web` 无该依赖、无 `node_modules/dsh-riper5`），需要时按“安装”章节执行。
- Linux 机器（`web` profile，npm 安装的 DSH 0.2.2-rc.3）：GitHub 源安装成功，`node_modules/dsh-riper5` 为真实目录、`0.7.0`；启用后 `/mode` 返回 `RESEARCH` / `状态存储：持久化` / `沙箱：read-only（engage 前：workspace-write）`，沙箱闸生效。
- 排障记录：`--dump-config` 里出现两段 `id: riper5` 时，第二段来自 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `disabled: true` 覆盖，会让插件静默不加载（旧会话可能还有残留提示）。在 Plugins 页启用，或删掉该覆盖块后重启。
- 会话提示：安装后新会话注入 `## RIPER-5 会话协议`，闸门生效。
