# Herdr Readable

为 Windows Herdr 定制的布局。它包含可配置的命令 Actions、多行 Agents 卡片、跨工作树的 Git 面板、Agent 会话历史、终端复制粘贴和资源管理器右键菜单。

![Herdr Readable](preview.png)

## Windows 安装或更新

把下面这句话交给目标 Windows 电脑上的编码 Agent。首次安装和以后更新都用同一句。目标电脑需要能通过 Git 访问仓库。

> 请阅读 `~/.config/herdr-app/AGENTS.md` 和 `https://github.com/sortbylist/herdr-readable.git` 仓库中的 `README.md`。已有这个仓库的 Git 克隆就运行 `.\Update.ps1`，否则先克隆再运行 `.\Install.ps1`，按原名安装或更新 Herdr Readable 布局和配套 mod。

手动操作也使用同一套脚本，在 PowerShell 7 中运行。

- **首次安装，或以前从 ZIP 安装过**。运行 `git clone https://github.com/sortbylist/herdr-readable.git`，进入 `herdr-readable` 目录并运行 `.\Install.ps1`，然后在 Herdr 中选择 `herdr-readable`。已有的同名布局和配套 mod 会先备份，再按原名更新。
- **已有 Git 克隆**。在克隆目录运行 `.\Update.ps1`。脚本要求工作树干净，先执行 `git pull --ff-only`，再调用安装脚本应用更新。

脚本保留其他布局和目标电脑已有的 `herdr-readable` 布局偏好。备份位于 `%LOCALAPPDATA%\herdr-customization-backups`。已在 Herdr App 0.1.20 和 Core 0.1.23 验证。仓库流程需要 Git。本机内嵌会话列表需要 Node.js。检测到 Claude Code 和 npm 时，脚本会从 npm 注册表安装 Claude Agent SDK。Pi 列表使用本机 npm 安装的 Pi。

Herdr 官方的 `add this layout` 和 `add this mod` 是交给 Agent 的导入提示。官方指南要求同名时给导入的文件或目录改名，并同步修改引用。重复导入可能多出一套。此仓库的脚本用于维护固定名称的安装。

布局和它依赖的 mod 在同一仓库发布。后续开发在这里修改源码、验证、提交和推送，其他电脑通过同一句提示拉取并应用更新。

## macOS 首次导入

在已安装 Herdr 的 Mac 上，可以把下面的提示交给 Agent。

> Read `~/.config/herdr-app/AGENTS.md`, then add this layout: https://github.com/sortbylist/herdr-readable.git

这个布局尚未在 macOS 上实测。PowerShell 安装、更新脚本和重启恢复仅支持 Windows。

## Spaces

点击 **Spaces** 右侧的 `+` 选择新 Space 的起始目录。本机 Windows 和 macOS 的选择器会从当前聚焦终端的目录打开。远端 Space 可输入该机器上的绝对路径。新 Space 的名字默认取所选目录名。Spaces 侧栏、Files、Git、Actions 和 Session History 的目录范围都使用保存的起始目录。Space 右键的 **Open in Explorer** 也直接打开该目录。

## Actions

在顶栏点击 **Add action**，填写 **Name** 和 **Command**，可选图标、工作目录以及运行位置（新标签页、右侧分屏或下方分屏）。工作目录留空时使用 Space 的起始目录，填写相对路径时以同一目录为基准，填写绝对路径时直接使用。原生 Windows 优先使用 PowerShell 7（`pwsh.exe`），未安装时回退 Windows PowerShell，并带进程级 `ExecutionPolicy Bypass`；WSL 和 Unix 环境使用 `sh`。

原生 Windows 的 Action 先以灰色显示原始命令，再执行，结束后回到 PowerShell 提示符，窗格保留命令、输出和报错。输入 `exit` 或关闭窗格即可结束会话。

每个 Space 单独保存 Actions 和上次运行项。同一个 Space 的所有标签页共用这份配置。点击顶栏主按钮运行上次使用的 Action，点击旁边的下拉箭头切换、添加或通过齿轮编辑现有 Action。

## Git

右侧标签栏的 **Git** 按钮打开 Git 面板，首次打开显示 **Changes**，之后恢复上次使用的视图。当前 Space 的仓库名称和分支集中显示，展开分组后加载该工作树的改动。首次进入时，单仓展开到第一层，多仓默认收起。**Expand one level** 展开当前视图的工作树，目录保持折叠；**Collapse all groups** 收起这些分组。切回 Space 时先显示上次的改动列表和展开位置，再后台更新。用 **Show linked worktrees** 显示自动发现的关联工作树，再展开需要查看的分组。起始目录本身位于关联工作树内时，直接显示该工作树。目录扫描限两层、2,000 个目录，遇到仓库即停止下钻。自动扫描默认跳过点目录（白名单为空）。本机和远端 Space 都从 Git 登记发现 linked worktree，从 `.gitmodules` 发现已初始化的直接子模块。也可用 **Add repository…** 补充本机仓库。点击文件查看 diff。

- **暂存与提交**。预览始终是 HEAD 与工作区的比较，已暂存和未暂存改动一起显示（同 IDEA 的 Local Changes）。工作区与 HEAD 相同时 diff 为空，并提示该文件有已暂存改动、Commit 会提交暂存内容。工具栏的 `+`/`−` 暂存或取消暂存当前文件，组标题上的暂存按钮作用于列表中的可暂存文件。底栏选择提交目标工作树并显示其暂存文件数，只提交该工作树的暂存内容；提交前会重新确认分支和 HEAD 未变，变化时刷新面板并要求再点一次。提交失败会保留提交消息。首次提交前也能取消暂存。
- **History**。列出当前仓库的最近提交，默认跟随筛选器，没有筛选时记住上次查看的仓库。列表上方的搜索框按提交消息、哈希或作者过滤当前仓库已加载的最近 60 条提交。选中后下方面板有 **Files** 和 **Details** 两栏，默认 Files：Files 列出改动的文件，点文件查看该提交里这个文件的 diff，与 Changes 共用同一套 diff、查找（`Ctrl+F`）、换行和拖选复制，左上角箭头返回文件列表；Details 显示作者、时间、完整消息和分支标签。打开 Details 时查询分支和标签，点击分支把历史切换到该分支。远端分支反映本地保存的远端引用。
- **软链接**。指向仓库的目录链接按真实工作树去重；普通 Git diff 按 Git 记录显示链接文本。Markdown 和图片走工作区文件预览。

## 重启恢复

Herdr Core 重建终端后，上次仍打开且已识别会话 ID 的 Agent 会出现在 **Agents** 原来的状态分组中，保留最后的状态、置顶和分组折叠选择。待恢复记录保存后，受影响的 Space 会先打开一个新的普通 PowerShell 标签，再清理该 Space 在本次 Core 启动时重建的旧 PowerShell 窗格，包括普通终端和分屏。标有 **Resume** 的行可在原 Space 和项目目录打开新标签页，继续同一段对话。只关闭并重开 App 时，Agents 会接回 Core 中仍在运行的会话。关闭 Space 会移除它的待恢复记录。

启动时，`herdr-readable` 会在识别上次会话和清理旧窗格期间暂时留空对应的标签栏和终端区。清理完成后显示新的 PowerShell。

Windows 上的会话列表和归档使用 PowerShell 7、Node.js 及本机 Agent CLI。Codex 通过 Windows 进程和现有会话锁识别已保存的对话，包括安装前已打开且仍在运行的对话；终端同时持有多把用户会话锁时，取最近建立的那把，即当前显示的对话。Claude Code 通过 `claude agents --json` 按终端进程识别会话，运行中换会话也会跟随。Pi 由安装到 `~/.pi/agent/extensions/herdr-recovery.ts` 的扩展记录会话，只在 Herdr 终端里写入。运行 `.\Install.ps1 -EnableRecovery` 可清理早期版本安装过的 Herdr 钩子和 PowerShell profile 条目。会话列表使用 Herdr 自己的本地记账文件，CLI 启动无需安装钩子。

本机 Codex 或 Claude Code 处于 **Idle** 或 **Done** 时，Agents 卡片右下角会显示 **Archive** 操作。只有单个终端的标签也可从顶部标签的右键菜单执行。分屏时可从 Agents 归档对应窗格。Herdr 在空闲时从终端启动参数或恢复检查点确认会话，确认前按钮显示 **Archive unavailable**；确认后点击会立即按普通 **Close** 流程关闭终端，App 确认窗格已移除后在后台归档。归档失败时终端保持关闭，会话仍可在 **Session History → Active** 中重新归档。成功的会话出现在 **Session History → Archived**。Pi 没有原生归档，因此不提供 Archive。

Windows 本机的 **Session History** 为 Codex、Claude Code 和 Pi 提供会话列表，可按目录或 Git 仓库筛选，按标题、目录和 ID 搜索，或按时间排序。点击会话会在原工作目录打开新终端。Codex 和 Claude Code 可切换 **Active / Archived**，点击 Archived 会话会取消归档并继续会话。Pi 使用单一列表。列表缓存有效期为 5 分钟，过期后先显示旧列表，再后台刷新。点击右上角 **Refresh** 可立即重新加载当前 Agent。远端或列表读取失败时，可打开 Agent 自带的终端选择器。详见 [RECIPE.md](RECIPE.md) 中的运行行为和依赖。

Pi 只在终端标题里写目录，所以 Pi 的 Agents 卡片另外显示会话自身的标题：会话命名后显示会话名，否则显示该会话的第一条用户消息。标题来自 Pi 恢复扩展记录的会话文件；扩展装入前已打开的会话，以及同一目录下未记录的多个 Pi 会话，仍显示 `π - 目录`。

## 开发

在每个改过的 `mods/<name>` 目录上运行 `herdr-app check`。标签栏 `sheet-tabs-readable` 基于 Herdr 自带的 `sheet-tabs`。布局仍使用自带的 `sheet-pane` 和图标素材，所以升级 App 后也要验证兼容性。

本布局及部分模块源于 Herdr App 0.1.20。上游许可见 [LICENSE](LICENSE)，改动说明见 [NOTICE](NOTICE)。
