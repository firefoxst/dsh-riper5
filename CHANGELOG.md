# Changelog

返回 [README](README.md)。

## 0.8.1（2026-12-08）

### 文本与审查流程

- 模式切换前先剥离成对引用（含反向引号）；`进入审查模式。独立审查` 先切模式，再按子句记录独立请求。
- 自审、独立审查、取消审查改为**子句精确匹配**；新增 `取消审查`，可清除待处理请求或在途独立审查。
- 条件/时序句（含 `修订后进入执行模式`）仍不自动批准；修订完成后需单独发送 `进入执行模式`。

### 审查生命周期

- 审查结束不再调用 `concludeTurn` 静默结束回合；通过和阻断都加报告锁，模型先用普通消息汇报 blockers/findings，用户消息或模式切换后释放；阻断状态只由有效决定或模式切换解除。
- 独立审查登记 activation 与 generation；`/mode off`/`取消审查` 会 dispose 审查员、递增 generation、丢弃在途结果。
- 审查员子会话不再被置 OFF 或还原可写沙箱；取消后可重新进入。
- 独立审查在 `manageSandbox:false` 且默认沙箱非只读时失败关闭。

### 阻断完整性

- `blockers>0` 时拒绝自审清零；`blockedHash` 跨模式保留，计划阻断下拒绝同 hash 原样重提；实现阻断允许重新规划。
- override 审计记录 hash/files；批准只清 `blockers`，保留 findings 并在 EXECUTE 提示中展示最多 5 条。

### 通知、审计与边界

- 审查完成替换旧的请求 notice；plan-review/review 的 audit 条目保留 compact findings。
- `childInheritedMode("OFF")` 落到 RESEARCH；审查员 deny 补齐 `present`/`todo_write`/`create_goal`/`update_goal`/`working_directory`；非 EXECUTE 拒绝 `office_convert`/`office_recalculate`。

## 0.8.0（2026-12-07）

- **对话式流转**：删除审批卡与 `userQuestions` 依赖；批准只由 `进入执行模式`/`/mode execute`/`批准执行`/`按规划执行` 完成，不认 `同意/可以/批准`。
- **转场矩阵**：`RESEARCH→INNOVATE/PLAN`、`INNOVATE→RESEARCH/PLAN`、`PLAN→RESEARCH/INNOVATE/EXECUTE`、`EXECUTE→PLAN/REVIEW`、`REVIEW→PLAN/EXECUTE`、任意→OFF、OFF→RESEARCH；`strictTransitions` 可关。`REVIEW→EXECUTE` 在无阻断时复用上次契约。
- **口语化触发**：支持 `mode plan`、`进入规划模式，先看 X`、`先做 X，然后进入执行模式`；条件/否定/代码/引用/多目标守卫。
- **审查默认自审**：`reviewMode:"on-request"`（默认）由用户命令触发；`auto-self` 要求提交后先自审。删除三档风险分级、路径配置与 hash 复用。
- **两阶段自审**：`propose_plan` 只存草稿；`review_plan` 单独提交 `basis/findings`；`submit_review` 同名双路径。
- **阻断冻结**：blocker 触发 `concludeTurn` + `blockedAt`，下一条用户消息解除；不再自动清 planId 或自动回退。
- **无文件契约**：计划不要求 `- 文件：`；空契约 EXECUTE 只读（`emptyContractSandbox` 可放宽）。
- 清理 `classifyReviewRisk`、`shouldReviewPlan`、`lastReviewed*`、`pendingChoice`。
- 移除 `riperMode` 会话投影与 wire 视图；`/mode` 命令输出替代模式卡片。

## 0.7.4（2026-12-07）

- 三档审查（independent/scoped/normal）、scoped reviewer、normal 审批标注（已在 0.8.0 移除）。

## 升级迁移（0.7 → 0.8）

- 配置：删除 `reviewPolicy`、`autoApproveText`、`reviewProtectedPaths`、`reviewLowRiskPaths`、`reviewScopedTimeoutMs`；新增 `reviewMode`、`emptyContractSandbox`、`strictTransitions`。
- 审查：不再有审批卡、三档风险分级、按 hash 复用审查；审查由用户命令触发，默认自审，独立审查按需。
- 计划：不再要求 `- 文件：`；空契约会进入只读 EXECUTE。
- 状态：旧记录里的 `lastFindings` 会读入 `findings`；旧的 `scoped/normal` 审查档位映射为 `null`，需要重新审查。旧 EXECUTE 批准（含 base）仍有效；旧 PLAN 草稿在 `on-request` 下可直接用命令批准，在 `auto-self` 下需要先自审。
- 审批卡：旧版本没有持久化的待审批记录，升级后不需要清理。
