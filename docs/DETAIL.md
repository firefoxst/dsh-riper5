# dsh-riper5 详情

把 RIPER-5 做成**会话级状态机**的 DeepSeek Harness 插件：用闸门约束模型和工具，而不是只靠系统提示。

## 三道闸门

| 闸门 | 位置 | 作用 |
| --- | --- | --- |
| 沙箱闸 | `sandbox/mode` 会话事件 | 只有 EXECUTE 拥有可写沙箱，其余模式物理只读 |
| 工具闸 | `ctx.tools.guard` | 非 EXECUTE 拒绝写入/计划/提权类工具；EXECUTE 只放行契约文件 |
| 提示闸 | `systemPrompt.section` | 注入当前模式职责、契约文件、阻塞项与输出格式 |

## 模式

| 模式 | 沙箱 | 允许做什么 |
| --- | --- | --- |
| RESEARCH（默认） | read-only | 只读调查，输出事实与未知项 |
| INNOVATE | read-only | 多方案比较，等用户选择 |
| PLAN | read-only | 写计划并调用 `propose_plan` |
| EXECUTE | workspace-write | 只修改已批准契约内的文件 |
| REVIEW | read-only | 调用 `submit_review` 启动独立审查 |
| OFF | 还原 engage 前 | 插件不干预（保留 deny 列表） |

## 审批与审查

- `propose_plan` 提交 markdown 计划：`# 标题`、`## 目标`、连续编号的 `## 步骤`、`## 验证方式`、`- 文件：<路径>`。
- 计划先交给独立审查员（默认 `spawn`，不继承父上下文）；blocker 一票否决。
- 通过后弹审批卡；Approve 立即进入 EXECUTE，Keep planning 把反馈交回模型。
- 独立审查按计划正文哈希执行：已通过审查的同一正文复用审查记录，正文改变或上次被否决则重新审查。
- `/mode execute` 在有草稿时批准草稿；`/mode off` 还原沙箱并终止本会话后台任务。

## 配置（`cordis.patch.yml`）

```yaml
- insert:
    - id: riper5
      name: dsh-riper5
      config:
        manageSandbox: true
        strictBash: false
        executeMode: workspace-write   # 或 restore
        reviewProvider: spawn
        reviewTimeoutMs: 600000
        autoApproveText: true
        textModeSwitch: true
        denyTools: []
        denyPrefixes: []
        shellTools: [bash, pwsh, powershell, shell]
        mcpReadOnlyTools: []
        revokeRunningWork: true
```

未知配置键会在加载时报错，避免拼写错误静默关闸。

## 状态

每个会话一个记录：`~/.dsh/storages/riper5/sessions/<会话id>.json`（storage domain，`per-record`，域版本 1）。读取走内存、写入持久化，因此重连、恢复、重启后模式仍在；fork 是新会话 id，不继承批准。

## 已知限制

- 契约只覆盖 `write`/`edit`/`apply_patch`；`shell` 与 `run_code` 的写副作用只受沙箱约束。
- 契约只锁路径、不锁内容，同文件内的任意改动不会被拦。
- 只读模式下构建/测试写盘会失败，审查员的写盘类验证会记为 `info`。
- 独立审查依赖部署提供 `subagents` 服务；缺失时计划审批会标注“未经独立审查”，`submit_review` 失败关闭。
- `terminal_list`/`terminal_read` 与 `mcpReadOnlyTools` 白名单在只读模式可用。

完整说明见仓库 README。
