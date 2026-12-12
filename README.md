# Herdr Readable

为 Windows Herdr 定制的布局：可配置的命令 Actions、多行 Agents 卡片、跨工作树的 Git 面板、Agent 会话历史、终端复制粘贴和资源管理器右键菜单。

![Herdr Readable](preview.png)

## Windows 安装或更新

把下面这段话交给目标电脑上的编码 Agent，首次安装和更新都用它。目标电脑需要能用 Git 访问仓库。

> 请阅读 `~/.config/herdr-app/AGENTS.md` 和 `https://github.com/sortbylist/herdr-readable.git` 仓库中的 `README.md`。已有这个仓库的 Git 克隆就运行 `.\Update.ps1`，否则先克隆再运行 `.\Install.ps1`，按原名安装或更新 Herdr Readable 布局和配套 mod。

手动操作同样在 PowerShell 7 里运行脚本：

- **首次安装**（含以前从 ZIP 安装的）：`git clone https://github.com/sortbylist/herdr-readable.git`，进入克隆目录运行 `.\Install.ps1`，然后在 Herdr 里选择 `herdr-readable`。同名的旧布局和 mod 先备份到 `%LOCALAPPDATA%\herdr-customization-backups` 再按原名覆盖，其他布局和这个布局已有的偏好保留。
- **已有 Git 克隆**：运行 `.\Update.ps1`。它要求工作树干净，执行 `git pull --ff-only` 后调用安装脚本。
- 想要重启后恢复终端，加 `-EnableRecovery`，两个脚本都接受。

已在 Herdr App 0.1.21 和 Core 0.1.23 验证。依赖：Git；本机会话列表需要 Node.js；检测到 Claude Code 和 npm 时脚本安装 Claude Agent SDK；Pi 列表使用本机 npm 安装的 Pi。

Herdr 官方的 `add this layout` 和 `add this mod` 是导入提示，同名时会改名并要求同步引用，重复导入可能多出一套。本仓库的脚本维护固定名称；开发在这里改、验证、提交、推送，其他电脑用同一句话拉取。

## macOS 首次导入

在已安装 Herdr 的 Mac 上，把下面的提示交给 Agent。

> Read `~/.config/herdr-app/AGENTS.md`, then add this layout: https://github.com/sortbylist/herdr-readable.git

布局尚未在 macOS 实测；PowerShell 脚本和重启恢复仅支持 Windows。

## Spaces

点击 **Spaces** 右侧的 `+` 选择起始目录，本机 Windows 和 macOS 的选择器从聚焦终端所在目录打开，远端 Space 输入该机器上的绝对路径，新 Space 默认取目录名。Spaces、Files、Git、Actions 和 Session History 都用这个保存的目录，Space 右键的 **Open in Explorer** 也打开它。

## Actions

顶栏 **Add action** 填 Name 和 Command，可选图标、工作目录和运行位置（新标签、右分屏、下分屏）。工作目录留空用 Space 起始目录，相对路径基于它，绝对路径直接使用。原生 Windows 优先 PowerShell 7，未安装时回退 Windows PowerShell，WSL 和 Unix 用 `sh`。命令、输出和报错留在窗格里，`exit` 或关闭窗格结束。Actions 和上次运行项按 Space 保存、同一 Space 的标签页共用。

## Git

标签栏 **Git** 打开面板，默认 **Changes**，之后恢复上次的视图。改动按工作树分组：单仓首次进入只展开第一层，多仓默认收起；**Expand one level** 和 **Collapse all groups** 批量开合；切回 Space 时先显示上次的列表再后台更新。扫描限两层、2,000 个目录，遇到仓库即停止下钻，点目录默认跳过；本机和远端 Space 都从 Git 登记找 linked worktree、从 `.gitmodules` 找已初始化的直接子模块，**Show linked worktrees** 显示自动发现的那些，**Add repository…** 补充本机仓库。

- **预览**。diff 始终是 HEAD 与工作区（同 IDEA 的 Local Changes），已暂存和未暂存改动一起显示；工作区与 HEAD 相同时提示该文件有已暂存改动、Commit 会提交暂存内容。`Ctrl+F` 查找、换行、拖选复制、Markdown 和图片预览各模式共用。
- **暂存与提交**。`+`/`−` 暂存或取消暂存单个文件，组标题上的按钮作用于整组可暂存文件。底栏选择提交目标并显示暂存数，只提交该工作树；点 Commit 前重新确认分支和 HEAD，变化时刷新面板并要求再点一次；失败保留提交消息，首次提交前也能取消暂存。
- **History**。最近 60 条提交，搜索框按消息、哈希或作者过滤；选中后下方 **Files** / **Details** 两栏，Files 看该提交的文件 diff，Details 看作者、时间、消息、分支和标签，点分支切换历史起点。远端分支反映本地保存的远端引用。
- **软链接**。指向仓库的目录链接按真实工作树去重；普通 diff 显示链接文本，Markdown 和图片走工作区文件。

## 重启恢复

Herdr Core 重建终端后，仍能按 ID 识别的 Agent 回到原分组并保留状态、置顶和折叠；受影响的 Space 先开一个普通 PowerShell 标签，再清掉本次启动重建的旧窗格。**Resume** 在原 Space 和目录打开新标签继续对话；只重开 App 时接回仍在运行的会话；关闭 Space 会移除待恢复记录。`herdr-readable` 在识别和清理期间会暂时留空对应标签栏和终端区。

Windows 的会话列表和归档用 PowerShell 7、Node.js 和本机 Agent CLI：Codex 用进程和现有会话锁识别对话（同时有多把用户锁时取最新那把），Claude Code 通过 `claude agents --json` 跟随终端进程，Pi 由装到 `~/.pi/agent/extensions/herdr-recovery.ts` 的扩展记录。Idle 或 Done 的卡片右下角有 **Archive**，单个终端也可从标签右键菜单执行；确认不了时显示 **Archive unavailable**，成功的会话出现在 **Session History → Archived**。Pi 没有原生归档。`.\Install.ps1 -EnableRecovery` 还能清理早期版本留下的 Herdr 钩子和 PowerShell profile 片段。

**Session History** 可按目录或 Git 仓库筛选、按标题/目录/ID 搜索、按时间排序，Codex 和 Claude Code 有 Active / Archived（点 Archived 会话即取消归档），Pi 单一列表；缓存 5 分钟，过期时先显示旧列表再后台刷新。Pi 卡片显示会话自身的标题（会话名或首条用户消息），扩展装入前打开的会话仍显示 `π - 目录`。运行行为和依赖详见 [RECIPE.md](RECIPE.md)。

## 开发

在每个改过的 `mods/<name>` 上运行 `herdr-app check`，有测试的再跑 `node mods/<name>/<file>.test.cjs`。标签栏 `sheet-tabs-readable` 基于 Herdr 自带的 `sheet-tabs`，布局仍使用自带的 `sheet-pane` 和图标素材，升级 App 后要重新验证兼容性。

本布局及部分模块源于 Herdr App 0.1.20，上游许可见 [LICENSE](LICENSE)，改动说明见 [NOTICE](NOTICE)。
