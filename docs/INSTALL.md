# 安装、升级与排障

返回 [README](../README.md)。

## 装到哪个 profile

- 客户端（Desktop）：`desktop` profile
- 浏览器 GUI（`dsh web`）：`web` profile
- 同一台机器两者都用时，各执行一次；插件状态按会话隔离，互不影响。
- 用浏览器打开 Desktop 应用自带的本地地址（Electron 托管）时仍是 `desktop` profile；只有 `dsh --profile web` / `dsh web` 启动、并打印带 token 的 `dsh web:` 地址的进程才是 `web` profile。

## Desktop 客户端（Electron）安装

Desktop 的 profile 由 Electron 独占，**不要用 CLI**（CLI 会报 `profile "desktop" is managed exclusively by the Electron application`）。在客户端界面里安装：

1. 打开左侧边栏的 **插件** 面板。
2. 点 **添加插件** → **安装第三方插件**。
3. 在 **包名或地址** 填入 `https://github.com/firefoxst/dsh-riper5#<40位commit>`；也可以填 `github:firefoxst/dsh-riper5#<commit>`。该输入支持 npm 包名、Git 仓库、本地目录；开发调试可填本仓库绝对路径（如 `D:\Workspace\riper5-plugin`）。
4. 点 **安装**，等待检查/安装完成；若出现构建脚本确认，确认后继续。
5. 在 **已安装** 列表找到 “RIPER-5 会话协议”，打开启用开关；按界面提示 **重启 DSH**。
6. 新建会话发送 `/mode`，能看到 `RIPER-5 模式：RESEARCH` 即成功。

浏览器 GUI（`dsh web`）也使用同一个 **插件** 面板，只是 profile 为 `web`；区别见上一节。

## web profile（CLI）安装

安装源只有一个：公开 GitHub 仓库 `firefoxst/dsh-riper5`（安装免凭据）。包本身既是 bundle（`package.json` 的 `dsh.bundle.patch`）又是插件，依赖和补丁行都写同一个包名，因此不出现机器相关路径。

注意：**CLI 只写依赖，不会替你选中 bundle**，选中要在 Plugins 页做一次。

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

## 启用与校验

Desktop 的 **添加插件** 入口会自动选中 bundle；若 **已安装** 列表里仍显示未启用，打开 “RIPER-5 会话协议” 的开关，并按提示重启。

CLI 的 `dsh plugin add` 只把包写进 profile 的 `dependencies`，不会写 `dsh.profile.bundles`；装完打开对应 surface 的 **插件** 页，找到 “RIPER-5 会话协议”，启用后重启进程。

`web` profile 可以用 CLI 校验：

```bash
dsh --profile web --dump-config | grep -n riper5
```

```powershell
& "<install-dir>\...\dsh.cmd" --profile web --dump-config | Select-String riper5
```

`desktop` profile 由 Electron 独占，CLI 会报 `profile "desktop" is managed exclusively by the Electron application`，改用 Plugins 页看行状态。

`plugin_manager` 的 `install_bundle`（Plugins 页的安装入口）与 CLI 不同：安装后会自动选中 bundle。

排障：若 `--dump-config` 里 `riper5` 出现两段、且第二段带 `disabled: true`（来源是 profile 的 `cordis.patch.yml`），说明插件被显式关闭；在 Plugins 页启用，或删掉该覆盖块后重启。

## 钉 commit 与升级

- 安装 spec 必须钉**完整 40 位 commit**：只有这种依赖才拥有 `update` 通道；分支或 tag 依赖会被标为不可更新。
- 升级：每台机器把 `<SHA>` 换成新 commit 重装（或对已装 bundle 执行 update）。回退：换回旧 `<SHA>`。
- 仓库地址 + commit 是唯一版本标识；`package.json` 的 `version` 只用于展示与诊断。

## 与 dsh-plan-mode 共存

`web` profile 的 standard preset 自带 `dsh-plan-mode`，它与本插件都会注入规划提示。只要不主动启用 plan-mode，两者互不干扰；若要同一会话并用，建议二选一：按 DSH 文档覆盖 `preset-standard` 声明，移除其中的 `planning` 组。

<a id="repair"></a>
## 修复旧版污染日志（repair）

≤0.2.0 的版本曾把 `riper/*` 自定义事件写进会话日志。DSH 读到未知事件类型会拒绝重建整个会话，因此旧日志需要离线修复。包内保留 `tools/repair-session-log.mjs`，要求 Node ≥24：

```bash
# 先 dry-run 扫描，不写文件
node tools/repair-session-log.mjs --scan ~/.dsh/sessions

# 确认后加 --apply；会先复制备份，再原子替换
node tools/repair-session-log.mjs --scan ~/.dsh/sessions --apply

# 单个日志
node tools/repair-session-log.mjs <session.v4.jsonl.zstd>
```

默认只标记 `riper/` 前缀的事件为 `ignorable`，不改变其他事件；`--prefixes` 可覆盖前缀，`--help` 查看用法。修复后请重启对应进程。不要对正在写入的会话日志执行 `--apply`。

## 卸载

```bash
# 一条命令移除依赖并取消选中
dsh plugin --profile <profile> remove dsh-riper5

# 校验：应无 riper5 输出
dsh --profile <profile> --dump-config | grep -n riper5
```

用 Plugins 页卸载时选择 Remove。需要彻底清理时，可再删除会话状态目录 `~/.dsh/storages/riper5/`（可选；删除后这些会话回到 RESEARCH）。
