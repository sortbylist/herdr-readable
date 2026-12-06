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

Herdr Core 重建终端后，上次仍打开且已识别会话 ID 的 Agent 会出现在 **Agents** 原来的状态分组中，保留最后的状态、置顶和分组折叠选择。标有 **Resume** 的行需要点击才会在原 Space 和项目目录打开新标签页，继续同一段对话。只关闭并重开 App 时，Agents 会接回 Core 中仍在运行的会话。关闭原窗格或 Space 后，对应会话行会随 Core 布局移除。

Windows 上的会话列表和归档使用 PowerShell 7、Node.js 及本机 Agent CLI。Codex 通过 Windows 进程和现有会话锁识别已保存的对话，包括安装前已打开且仍在运行的对话。运行 `.\Install.ps1 -EnableRecovery` 可为 Herdr 菜单新建的 Claude Code 会话记录 ID，并清理早期版本安装过的 Herdr 钩子和 PowerShell profile 条目。会话列表使用 Herdr 自己的本地记账文件，CLI 启动无需安装钩子。

本机 Codex 处于 **Idle** 或 **Done** 时，右击顶部标签名称或打开 Agents 会话行的 **⋯** 菜单，选择 **Close and archive**。标签菜单适用于只有一个终端的标签。分屏时可从 Agents 关闭对应窗格。选择后立即定位已保存的会话 ID，定位失败时保留原终端并提示。定位成功后按普通 **Close** 流程关闭，App 确认对应窗格已移除后按该 ID 归档。关闭后归档失败，可在同一窗口点 **Retry archive**。归档记录出现在 **Session History → Archived**。

Session history 从目标机读取历史。仓库只收录源码、配置模板和演示截图。详见 [RECIPE.md](RECIPE.md) 中的运行行为和依赖。

## 开发

在每个改过的 `mods/<name>` 目录上运行 `herdr-app check`。标签栏 `sheet-tabs-readable` 基于 Herdr 自带的 `sheet-tabs`。布局仍使用自带的 `sheet-pane` 和图标素材，所以升级 App 后也要验证兼容性。

本布局及部分模块源于 Herdr App 0.1.20。上游许可见 [LICENSE](LICENSE)，改动说明见 [NOTICE](NOTICE)。
