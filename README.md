# Herdr Readable

为 Windows Herdr 定制的布局：可配置的命令 Actions、多行 Agents 卡片、跨工作树的 Git 面板、Agent 会话历史、终端复制粘贴和资源管理器右键菜单。

![Herdr Readable](preview.png)

## 需要 PowerShell 7

Windows 上本布局**只支持 PowerShell 7**（`pwsh.exe`），不支持 Windows PowerShell 5.1。
文件浏览、路径搜索、图片预览、Git 面板、Actions、Open in Explorer、桌面通知和重启恢复
都依赖它；缺 `pwsh.exe` 时这些功能不可用。

先确认本机版本：

```powershell
pwsh -NoProfile -Command $PSVersionTable.PSVersion.Major
```

不是 7 就装：

```powershell
winget install --id Microsoft.PowerShell --source winget
```

官方 MSI 会把 `C:\Program Files\PowerShell\7` 加进 `PATH`；用 ZIP 版要手动加，
否则 Herdr 找不到 `pwsh.exe`。装完重启 Herdr。

## 安装或更新

把下面这句话交给目标电脑上的 Agent，首次安装和以后更新都用它。

> Read `~/.config/herdr-app/AGENTS.md`, then add this layout: https://github.com/sortbylist/herdr-readable.git

Windows 首次安装。仓库放在 `%LOCALAPPDATA%\herdr-readable\repo`：

```powershell
git clone https://github.com/sortbylist/herdr-readable.git "$env:LOCALAPPDATA\herdr-readable\repo"
cd "$env:LOCALAPPDATA\herdr-readable\repo"
pwsh -NoProfile -File .\Install.ps1
```

安装脚本把布局和 `mods/` 复制到 `~/.config/herdr-app`，同名的旧文件先备份到 `%LOCALAPPDATA%\herdr-customization-backups`，其他布局和这个布局已有的偏好保留；克隆路径记在 `%LOCALAPPDATA%\herdr-readable\source.txt`，下次更新靠它找到克隆。装完在 Herdr 里选 `herdr-readable` 布局。

Windows 更新：进入同一个克隆运行 `.\Update.ps1`。

```powershell
cd "$env:LOCALAPPDATA\herdr-readable\repo"
pwsh -NoProfile -File .\Update.ps1
```

它先从远端取最新提交，把克隆重置到远端，再用它重新安装。以远端为准：克隆里未提交的改动和本地提交都会被丢弃，更新不会因为冲突停下——这个克隆只用来安装，不要在里面开发。找不到克隆（例如当初只用 Herdr 的 `add this layout` 导入，本机没有工程目录）就重新克隆一份再跑 `.\Install.ps1`，结果一样。

已在 Herdr App 0.1.21 和 Core 0.1.23 验证，需要 Git 和 PowerShell 7；本机会话列表还需要 Node.js。

本机 Windows 的 Files 面板优先用 `PATH` 中的 Node.js 读取目录，加快展开速度。未安装 Node.js 时仍用 PowerShell 7。远端和 WSL 不受影响。

macOS 用同一句话，只导入布局和 mod；PowerShell 脚本、更新和重启恢复只支持 Windows。

## Spaces

点击 **Spaces** 右侧的 `+` 选择起始目录：弹出系统的文件夹选择器，它会打开在上次用的位置；新 Space 默认取目录名。远端 Space 和 WSL 的路径在本机之外，改为填该机器上的绝对路径。Spaces 侧栏、Files、Git、Actions 和 Session History 都以这个目录为范围；右键 **Open in Explorer** 打开它。

Files 和 Git 支持直接预览图片，也可点击 Markdown 中单独成行的本地图片打开大图。100% 表示原始尺寸，小图不自动放大，大图等比缩小到完整可见，右上角显示相对原图的比例。可用标题栏按钮或滚轮缩放，拖动查看细节，点击百分比恢复自动适配。

## Actions

顶栏 **Add action** 填命令，可选图标、工作目录和运行位置（新标签、右分屏、下分屏）。命令在窗格里执行，输出和报错留在窗格中，`exit` 或关闭窗格结束。本机 Windows 会等 PowerShell 7 提示符出现后再提交命令，可用方向键 ↑ 调出上一条命令。Actions 和上次运行项按 Space 保存，同一 Space 的标签页共用；点主按钮运行上次那项，旁边的箭头切换、添加或编辑。

## 大窗预览

Files 和 Git 的文件、目录右键菜单提供 **Copy Name** 和 **Copy Full Path**。本机 Windows 路径还可在资源管理器中打开，远端路径只提供复制。大窗标题显示完整路径，长路径从中间省略，悬停可看全路径。点击路径旁的复制按钮复制完整路径，拖动标题栏仍可移动窗口。History 的提交号单独显示，不会复制到路径中。

Files 和 Git 支持直接预览图片，也可点击 Markdown 中单独成行的本地图片打开大图。100% 表示原始尺寸，小图不自动放大，大图等比缩小到完整可见，右上角显示相对原图的比例。可用标题栏按钮或滚轮缩放，拖动查看细节，点击百分比恢复自动适配。Git 的 Changes 面板和弹窗可在 SVG 图片与文本差异之间切换。

Settings > Look 的 **Open views in a popup**（默认开）让 Files、改动和 History 文件在浮动大窗里打开；大窗盖住整窗，点面板外任意处（左键或右键）即关闭，不会点到下面，标题栏拖动移动，拖右下角实时缩放，大小和位置会被记住，关掉就在侧栏内预览。Markdown 里的图片点开时在同一大窗内叠一层大图，标题栏出现返回按钮，`Esc` 先退回文件，图片下面的文件保持原位；侧栏点图片同样用这个窗口打开。侧栏预览工具栏的 ↖ 始终可用大窗打开，大窗工具栏的 ↘ 把同一文件放回侧栏，已解码的图片随交接带走，不必重新读取。

## Git

标签栏 **Git** 打开面板，默认 **Changes**，之后恢复上次的视图。

- **改动列表**。按工作树分组显示本地改动。单仓首次进入自动展开第一层，多仓默认收起；**Expand one level** 和 **Collapse all groups** 批量开合，切回 Space 时先看到上次的列表。**Show linked worktrees** 显示自动发现的关联工作树，**Add repository…** 补充本机仓库。找不到的仓库会提示，可以再加。
- **预览**。点文件看它相对上次提交的全部改动，已暂存和未暂存一起显示。工作区与该文件上次提交的内容相同时给出提示：它还有已暂存的改动，提交会带上。
- **暂存与提交**。`+`/`−` 暂存或取消暂存当前文件，组标题上的按钮作用于整组。底栏选提交目标并显示暂存数，只提交该工作树的暂存内容；提交前若分支或最新提交变了，会刷新面板并要求再点一次；失败保留消息。
- **History**。列出当前仓库最近的提交，搜索框按消息、哈希或作者过滤。选中后下方分 **Files** 和 **Details**：Files 看该提交里每个文件的 diff，Details 看作者、时间、消息、分支和标签，点分支把历史起点切过去。远端分支以本地保存的远端引用为准。
- **链接**。指向仓库的目录链接按真实工作树去重；普通 diff 显示链接文本，Markdown 和图片显示工作区文件。

## 重启恢复

Herdr Core 重建终端后，能识别会话的 Agent 回到原来的状态分组，**Resume** 在原 Space 和目录打开新标签继续对话；只重开 App 时会接回仍在运行的会话。Idle 或 Done 的卡片右下角有 **Archive**（单个终端也可从标签右键菜单执行），归档的会话在 **Session History → Archived** 里可以取消归档继续；同一入口与悬停在卡片上时的 Fork 按钮还支持 **Fork in New Tab**，在原工作目录用独立进程分叉 Codex、Claude Code 或 Pi 会话（新标签名带 `↳` 图标前缀，不影响原会话）。

**Session History** 可按目录或 Git 仓库筛选、按标题/目录/ID 搜索、按时间排序；Codex 和 Claude Code 分 Active / Archived，Pi 是单一列表。行尾 `⋯` 菜单支持 **Fork in New Tab**（Codex/Claude Code 同时保留归档项）。Pi 的卡片显示会话自身的标题——会话名，没有就用第一条用户消息。需要 PowerShell 7、Node.js 和本机 Agent CLI；Pi 没有原生归档。细节见 [RECIPE.md](RECIPE.md)。

## 开发

在每个改过的 `mods/<name>` 上运行 `herdr-app check`，有测试的再跑 `node mods/<name>/<file>.test.cjs`。标签栏 `sheet-tabs-readable` 基于 Herdr 自带的 `sheet-tabs`，布局仍使用自带的 `sheet-pane` 和图标素材，升级 App 后要重新验证兼容性。

本布局及部分模块源于 Herdr App 0.1.20，上游许可见 [LICENSE](LICENSE)，改动说明见 [NOTICE](NOTICE)。
