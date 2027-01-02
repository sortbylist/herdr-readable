# Herdr Readable

保留 Herdr 的工作区外观，在左侧快速找回项目和 Agent 会话，在右侧阅读文件及改动。Windows 用户可以从这些列表直接打开资源管理器。

![Herdr Readable](preview.png)

## What you see

左侧栏默认 268 px，允许折叠为窄栏。上方 46 px 放搜索和侧栏按钮，中段上下排列 Spaces 与 Agents。Agents 底部有 34 px 的 Session history 入口，底栏 32 px 放机器和设置。

右侧顶部是 46 px 高的终端标签栏，下面是终端和默认收起的 368 px 宽 Files / Git 面板。颜色跟随 Herdr 当前主题的 `chrome`、`background` 、`foreground`、`muted`、`dim` 等颜色。终端保留用户选择的等宽字体。

## How it behaves

- 点击 Space 切换工作区，点击 Agent 聚焦对应终端。列表保留 Herdr 的状态点、工作时长、置顶和子 Agent 折叠。Agents 侧栏从本轮完成起显示 Done 3 分钟，随后自动归入 Idle。首次查看时蓝点消失，卡片留在 Done 分组，且不会重新计时。开始新任务或需要处理时，立即显示 Working 或 Needs you。Pi 的终端标题只有目录，卡片改由 `pi-title.cjs` 读会话文件，显示会话名或第一条用户消息；会话文件来自 Pi 恢复扩展的记录，同一目录存在多个未记录的 Pi 会话时保留终端标题，避免串用。
- 点击 Spaces 标题旁的 `+` 选择起始目录。本机弹出系统的文件夹选择器（打开在上次用的位置）；远端机器和 WSL 的路径在本机之外，改为填绝对路径。侧栏名称和 Git 状态、Files、Git、Actions 及会话历史范围使用 Space 保存的目录。普通 New Tab 跟随聚焦终端。
- Herdr Core 重建终端后，上次仍打开且能按 ID 恢复的会话留在 Agents 原分组中。受影响的 Space 先新建一个普通 PowerShell 标签，再关闭本次重建的旧 PowerShell 窗格。点击 Resume 才在原 Space 打开会话。Idle 或 Done 的本机 Codex 和 Claude Code 会话可用 Archive。入口位于顶部单终端标签的右键菜单和 Agents 卡片；会话在后台绑定，按钮可点击后关闭窗格并异步归档。Pi 没有原生归档，不提供 Archive。Idle 或 Done 的本机 Codex、Claude Code 和 Pi 会话支持 **Fork in New Tab**（入口为顶部单终端标签右键菜单、Agents 卡片悬停按钮以及 Session History 行尾「⋯」菜单）：在当前 Space 以原工作目录启动独立进程调用各 CLI 原生 fork 命令（`codex --no-daemon fork <id>`、`claude --resume <id> --fork-session`、`pi --fork <path>`），新标签名加 `↳` 图标前缀，原标签与原会话保持不变；多锁无法唯一确认最新锁时不猜测，提示改由 Session History 选择。
- Session history 居中打开 680 × 478 px 搜索框。本机 Windows 的 Codex、Claude Code 和 Pi 显示各自历史，界面每页最多 50 条。默认选中 `CWD`，只看从所选 Space 的起始目录启动的会话。目录属于 Git 仓库时可选 `Repo`，查看同一仓库内的会话，包括关联的 worktree。`All` 不限目录，没有目录上下文时范围栏只显示 `All`。可按标题、目录或 ID 搜索，按开始或最近更新时间排序。模块内按机器、目录和 Agent 缓存列表 30 秒，并串行预加载其余 Agent；关闭弹窗后重新打开仍复用缓存。缓存过期时先显示旧列表，再后台刷新并保留当前页和选中行。Codex 和 Claude Code 有 `Active / Archived` 筛选；每行「⋯」菜单提供 `Fork in New Tab` 与 `Archive`（归档成功后可撤销）。点击 Archived 项会直接取消归档，不显示额外按钮或行尾菜单。Pi 始终单列显示，不区分 Active / Archived，行尾「⋯」菜单仅提供 `Fork in New Tab`。远端 Agent 或列表读取失败时使用原生会话选择。
- Files 的 Expand All 和 Collapse All 批量开合普通目录，目录链接可逐个展开。Git 的 Changes 视图首次只自动展开单仓的第一层，不再默认选中文件，点击才上下分栏打开预览，预览工具栏的 ✕ 关闭后分栏随之收起。Expand one level 展开当前视图的工作树一级，Collapse all groups 收起分组。单击组标题只开合本组，并保留手动展开的目录。切回 Space 时恢复改动列表和目录展开状态，再后台刷新。一级目录链接指向的仓库按工作树去重。自动发现的 linked worktree 可以通过 Show linked worktrees 显示，再按需展开。上下拖动列表和预览之间的分隔线可调整两块区域的高度。两个面板都可直接预览 PNG、JPEG、WebP、GIF、BMP 和 SVG（最多 5 MiB）。100% 为原始尺寸，小图不放大，大图等比缩小到完整可见，显示相对原图的比例。支持滚轮和标题栏按钮缩放，放大后可以拖动，点击百分比恢复自动适配。Git 的 Changes 面板和弹窗可在 SVG 预览和文本差异间切换。Git 还支持查看 diff、切换换行、预览 Markdown、逐文件或整个工作树暂存，以及显式选择目标工作树提交。预览只是 HEAD 与工作区的比较，不再区分已暂存与未暂存；提交前会重新核对分支与 HEAD。Git 的提交搜索框和提交框可用右键粘贴。Settings > Look 的 Open views in a popup（默认开）让 Files、改动和 History 文件在浮动大窗里打开；大窗盖住整窗，点面板外任意处即关闭且不会点到下面，拖标题栏移动，拖右下角实时缩放，大小和位置会被记住，关掉则回到侧栏内预览。Markdown 里的图片点开时在同一大窗内叠一层大图，标题栏有返回按钮，`Esc` 先退回文件；侧栏点图片也用这个窗口。侧栏工具栏的 ↖ 始终用大窗打开，大窗工具栏的 ↘ 把同一文件放回侧栏，已解码的图片随交接带走。
- Files 打开 Markdown 后，可用标题栏图标切换渲染预览和原始内容。Files 源码和 Git diff 都可用换行图标切换自动换行。工具栏图标有悬停说明。
- 打开文本文件后，按 `Ctrl+F` 或点击放大镜可在当前视图查找。`Enter` 选择下一处，`Shift+Enter` 选择上一处。再次点击放大镜或按 `Esc` 关闭查找栏。Markdown Preview 保持渲染模式，按 Markdown 源码匹配，并在对应的可见文字上高亮；屏幕外的匹配项不会自动滚入视野。
- 文件列表本身也能搜索：按 `Ctrl+F` 或点标题栏放大镜，输入即过滤当前 Space 目录下的文件名和目录名。结果按相对路径合并成树，共用父目录只显示一次。直接命中目录时默认只显示该目录，点击箭头或目录名原地展开、再点收起。点击文件打开预览，返回后仍是这批搜索结果；`Enter` 打开第一个文件结果，`Esc` 关闭搜索回到普通文件树。Git 仓库按关键词查询路径并遵循 `.gitignore`，普通目录按相对路径匹配。面板最多显示 300 条命中，提示结果过多时可继续输入关键词，在整个搜索范围内重新查找。搜索栏打开时展开/折叠按钮暂时隐藏；打开文件后的 `Ctrl+F` 仍是文件内查找。
- Files、Git 的文件和目录右键可复制名称或完整路径。本机 Windows 路径还可在资源管理器中打开。弹窗标题显示完整路径，悬停查看被省略的部分，点击路径旁的按钮复制完整路径。History 的提交号单独显示。
- Git 的 diff 保留红绿底色、Git 行号和 `@@` 分块头，可拖选多行并用 `Ctrl+C` 复制。
- Git 的 History 选中提交后，下方面板分 Files 和 Details：Files 列出改动文件，点文件看该提交的 diff，沿用 Changes 的查找、换行和选择复制；Details 显示作者、时间和包含该提交的本地及远端分支，点击分支把历史切到那个分支（合并视图下先把范围收窄到那个仓库，否则按时间混排的列表里看不出切换）。标题后有回退按钮，把历史退回上一个选过的分支，退到底就是该仓库当前分支。提交列表上方的搜索框边打边搜：在所有仓库的所有 ref 里查提交消息、哈希或作者，结果合并成一份列表，停顿 300 ms 才发一轮查询。提交详情中的标题、消息、作者和时间可选择复制，分支行用于切换历史起点。
- Windows 上从 Spaces 打开保存的起始目录。从 Files 打开目录或选中文件。从 Git 选中文件，若已删除则打开最近还存在的父目录。
- 启用 Herdr 的 `copy_on_select` 时，终端拖选后松开鼠标即复制，在同一窗口的面板外松开也有效。右键菜单提供 Copy 和 Paste。

## Built from

`layouts/herdr-readable.json` 基于 Herdr App 的 `main` 布局。根节点左右分栏，左侧 `sheet-side-explorer` 以 `part` 区分顶部、Spaces、Agents、底栏，`agent-session-history` 同时提供常驻按钮和 picker 浮层。右侧 `sheet-tabs-readable` 基于 `sheet-tabs`，统一绘制活动标签主体和两侧圆角的悬停颜色。终端继续使用 `sheet-pane`，`files-explorer` 和 `changes-readable`（Git 面板）用 `bare` 放在侧栏堆叠中，标签栏入口显示为 Git。布局根的 `terminal_menu` 指向 `terminal-clipboard-menu`。Files 和 Git 共用 `explorer-menu` 浮层和 PowerShell 启动器。

模块通过 `exec` 执行 Git，按需执行 PowerShell 7 或 `sh` 列目录；Git 面板批量读取 `.git`、HEAD、worktree 登记和 `.gitmodules` 发现仓库，最多两层、2,000 个目录，遇到仓库即停止，自动扫描跳过点目录（白名单为空），结果缓存五分钟。远端先用 `sh`，不可用时改用 PowerShell 7（远端 Windows 主机同样需要装 PowerShell 7）。History 的提交列表默认合并当前 Space 的所有仓库，按时间倒序排列，滚到底部自动加载下一页；搜索框边打边搜，向所有仓库的所有 ref 查一次提交消息和作者，哈希按提交解析，停顿 300 ms 才发一轮查询。提交列表用 `git log -z` 带回消息和父提交，进入 Details 后用一次 `for-each-ref --contains` 查询分支与标签。改动文件列表对比第一父提交，根提交由 `git diff-tree --root` 处理，两者结果按工作树和提交缓存；重复点击不重新查询。展开的分组并发执行最多两条 `git status --porcelain=v2`，每 60 秒检查一次并响应本机目录通知。窗口失焦或改动面板隐藏时暂停后台检查。Files 和 Git 通过 `readTextFile` 读取用户工作目录内的文件，通过 `watchFolder` 观察改动。Files 等待输入短暂停顿后调用 `git ls-files`，普通目录则通过 PowerShell 7 或 `find` 搜索。同一搜索栏串行查询，已有完整结果时可在本地继续筛选。Git 预览用一条 `git diff HEAD` 比较 HEAD 与工作区（没有首个提交时用 `git diff`，此时工作区无差异再补一次 `--cached`），点 Commit 先用 `git rev-parse` 复核分支与 HEAD。侧栏通过 `hc` 查询机器、终端或更新置顶标签。打开历史面板时经 Node.js 读取本机历史：Codex 使用 `thread/list` 和 `thread/archive`，Claude Code 使用 Agent SDK 的列表和归档 API，Pi 只读取 SessionManager 列表。列表会检查原始工作目录是否存在。Explorer 启动器调用本机 Windows Shell 打开目录或选中文件。模块源码没有独立的网络请求。

`recovery/` 收录 Windows 安装模板和 PowerShell 脚本。Codex 通过 Windows Restart Manager 只读查询会话锁和进程归属，并从会话文件首条元数据辨识用户对话；同一终端有多把有效用户锁时按锁文件创建时间取最新的一把（Fork 复用此规则，归档仍要求唯一）。Claude Code 用 `claude agents --json` 把终端前台进程匹配到会话，启动 checkpoint 作为旧版本的回退；检测到 `--fork-session` 时忽略命令行中的 `--resume` 父会话 ID，仅信任实时进程匹配，未确认时禁止归档或 Fork。Pi 由 `herdr-recovery.ts` 扩展在 `session_start` 时登记会话文件，安装脚本把它复制到 Pi 的全局扩展目录，非 Herdr 环境不写入。会话绑定保存在 `%LOCALAPPDATA%\herdr-session-recovery\previous-sessions`，显示状态存在模块自己的本地存储。Space、Tab 和窗格由 Core 保存。Archive 复用普通关闭命令；App 从终端参数、恢复检查点或 Claude Code 报告的终端前台进程预取 Codex/Claude Code 会话，点击后立即关闭终端，并由 Agents 列表的后台队列在确认窗格移除后归档。直接复制布局和模块时，Codex 历史仍可以用原生 `resume` 打开会话。

## Watch out

适配基准为 Herdr App 0.1.21 和 Core 0.1.23。Windows 上只支持 PowerShell 7（`pwsh.exe`），不支持 Windows PowerShell 5.1；缺 `pwsh.exe` 时文件浏览、Git 面板、Actions、桌面通知和重启恢复都不可用。复制 `layouts/` 和各 `mods/<name>/`，自带的 Herdr 模块由目标 App 提供。若安装时改模块名，也要更新自引用的浮层名称、资源路径和脚本路径。

Explorer 只用于本机可识别的 Windows 路径。终端应用捕获鼠标时，可用 Herdr 的 Shift 拖动选区。本机 Windows 的 Files 目录列表优先用 `node` 执行 `list-directory.cjs`，找不到 `node` 时用 PowerShell 7。本机 Windows 的内联会话列表使用 `node`。Codex 使用 `codex app-server`，Claude Code 使用 `agent-session-history` 自带的 Claude Agent SDK。Windows 安装和更新时，如果已安装的依赖与仓库清单和锁文件一致，且会话接口可以加载，就原地复用。首次安装、依赖变化或检查失败时才运行 `npm ci --prefer-offline`，优先使用 npm 缓存。Pi 使用 `PATH` 中已有的 Pi SDK。配套重启恢复需要 PowerShell 7 和已安装、已配置的 Agent。

## Done when

- 自定义模块通过 `herdr-app check`。切换到 `herdr-readable` 后正常渲染，悬停活动标签时主体和两侧圆角同步变色。
- 能搜索多页和已归档的 Codex 会话，切换两种时间排序，并按选中的会话 ID 打开。
- 长 diff 行可切换换行，能跨行拖选并复制。Files 和 Git 可用 `Ctrl+F` 查找当前文本，并在 Markdown 预览中原地高亮。Files 目录可用 `Ctrl+F` 搜索文件名和目录名，点击结果展开祖先目录并定位；`node mods/files-explorer/path-search.test.cjs` 通过。Git 的 History 搜索框能按消息、短哈希或作者过滤，提交搜索框和提交框可右键粘贴，刷新完成后按钮恢复为 Refresh 图标。Git 预览只有 HEAD↔工作区一种（部分暂存文件不再分两份；工作区与 HEAD 相同时提示 Commit 会用暂存内容）；提交前分支或 HEAD 变化时面板会阻止提交并刷新。
- Windows 终端选区释放后可从剪贴板取出文字，右键 Copy 和 Paste 可用。
- Spaces 默认目录在仓库外、终端位于仓库子目录时，菜单仍打开仓库根。Files 文件被选中，Git 已删除文件定位到仍存在的父目录。Git 面板按需展开主工作树和 linked worktree 的改动，子工作树在父组里不会生成空白文件行。
