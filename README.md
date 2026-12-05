# Herdr Readable

为 Windows Herdr 定制的布局。它包含 Changes 换行与 Markdown 预览、Agent 会话历史、终端复制粘贴和资源管理器右键菜单。

![Herdr Readable](preview.png)

## Windows 安装或更新

把下面这句话交给目标 Windows 电脑上的编码 Agent。首次安装和以后更新都用同一句。目标电脑需要能通过 Git 访问仓库。

> 请阅读 `~/.config/herdr-app/AGENTS.md` 和 `https://github.com/sortbylist/herdr-readable.git` 仓库中的 `README.md`。已有这个仓库的 Git 克隆就运行 `.\Update.ps1`，否则先克隆再运行 `.\Install.ps1`，按原名安装或更新 Herdr Readable 布局和配套 mod。

手动操作也使用同一套脚本，在 PowerShell 7 中运行。

- **首次安装，或以前从 ZIP 安装过**。运行 `git clone https://github.com/sortbylist/herdr-readable.git`，进入 `herdr-readable` 目录并运行 `.\Install.ps1`，然后在 Herdr 中选择 `herdr-readable`。已有的同名布局和配套 mod 会先备份，再按原名更新。
- **已有 Git 克隆**。在克隆目录运行 `.\Update.ps1`。脚本要求工作树干净，先执行 `git pull --ff-only`，再调用安装脚本应用更新。

脚本保留其他布局和目标电脑已有的 `herdr-readable` 布局偏好。备份位于 `%LOCALAPPDATA%\herdr-customization-backups`。已在 Herdr App 0.1.20 和 Core 0.1.23 验证。仓库流程需要 Git，Codex 历史功能需要 Node.js 和 Codex CLI。

Herdr 官方的 `add this layout` 和 `add this mod` 是交给 Agent 的导入提示。官方指南要求同名时给导入的文件或目录改名，并同步修改引用。重复导入可能多出一套。此仓库的脚本用于维护固定名称的安装。

布局和它依赖的 mod 在同一仓库发布。后续开发在这里修改源码、验证、提交和推送，其他电脑通过同一句提示拉取并应用更新。

## macOS 首次导入

在已安装 Herdr 的 Mac 上，可以把下面的提示交给 Agent。

> Read `~/.config/herdr-app/AGENTS.md`, then add this layout: https://github.com/sortbylist/herdr-readable.git

这个布局尚未在 macOS 上实测。PowerShell 安装、更新脚本和重启恢复仅支持 Windows。

## 重启恢复

在需要这项功能的 Windows 电脑上运行 `.\Install.ps1 -EnableRecovery`。它为 PATH 中存在的 Codex、Claude Code 合并 `SessionStart` 钩子，更新 PowerShell 7 通用 profile，并启用 Core 的 `restore_screen`。按 Codex 的提示审核并信任钩子。后续普通更新继续同步配套脚本，钩子配置变更可通过 `.\Update.ps1 -EnableRecovery` 应用。

Session history 从目标机读取历史。仓库只收录源码、配置模板和演示截图。详见 [RECIPE.md](RECIPE.md) 中的运行行为和依赖。

## 开发

在每个改过的 `mods/<name>` 目录上运行 `herdr-app check`。布局结构复用 Herdr 自带的 `sheet-pane`、`sheet-tabs` 以及图标素材，所以升级 App 后也要验证兼容性。

本布局及部分模块源于 Herdr App 0.1.20。上游许可见 [LICENSE](LICENSE)，改动说明见 [NOTICE](NOTICE)。
