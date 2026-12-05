# Herdr Readable

保留 Herdr 的工作区外观，在左侧快速找回项目和 Agent 会话，在右侧阅读文件及改动。Windows 用户可以从这些列表直接打开资源管理器。

![Herdr Readable](preview.png)

## What you see

左侧栏默认 268 px，允许折叠为窄栏。上方 46 px 放搜索和侧栏按钮，中段上下排列 Spaces 与 Agents。Agents 底部有 34 px 的 Session history 入口，底栏 32 px 放机器和设置。

右侧顶部是 46 px 高的终端标签栏，下面是终端和默认收起的 368 px 宽 Files / Changes 面板。颜色跟随 Herdr 当前主题的 `chrome`、`background` 、`foreground`、`muted`、`dim` 等颜色。终端保留用户选择的等宽字体。

## How it behaves

- 点击 Space 切换工作区，点击 Agent 聚焦对应终端。列表保留 Herdr 的状态点、工作时长、置顶和子 Agent 折叠。状态点随主题显示 working、blocked、done，idle 行文字降低亮度。
- Session history 居中打开 680 × 478 px 搜索框。本机 Windows Codex 显示当前账户的分页历史，每页最多 50 条。可按标题、目录或 ID 搜索，按开始或最近更新时间排序，筛选归档状态。打开已归档会话前确认取消归档。Claude Code、Pi 和远端 Agent 使用原生会话选择。
- Files 和 Changes 的标题栏都有 Expand All 和 Collapse All。Files 批量展开普通目录，目录链接可逐个展开。Changes 按目录树显示 Git 改动，目录默认展开。上下拖动列表和预览之间的分隔线可调整两块区域的高度。两个面板都可直接预览 PNG、JPEG、WebP、GIF 和 BMP（最多 5 MiB）。图片预览支持滚轮和 `−`、`+` 缩放，放大后可以拖动，点击百分比可恢复适应面板。Changes 还支持查看 diff、切换换行、预览 Markdown 和提交改动。搜索框和提交框可用右键粘贴。
- Files 打开 Markdown 后，可在标题栏用 Preview 和 Source 切换渲染预览与原始内容。打开原始内容时，可用同一行的 Wrap 切换自动换行。
- Windows 上从 Spaces 打开终端仓库的根目录。从 Files 打开目录或选中文件。从 Changes 选中文件，若已删除则打开最近还存在的父目录。
- 终端左键拖动释放时补做复制检查。右键菜单提供 Copy 和 Paste，保留原有终端控制。

## Built from

`layouts/herdr-readable.json` 基于 Herdr App 的 `main` 布局。根节点左右分栏，左侧 `sheet-side-explorer` 以 `part` 区分顶部、Spaces、Agents、底栏，`agent-session-history` 同时提供常驻按钮和 picker 浮层。右侧沿用 `sheet-tabs`、`sheet-pane`，`files-explorer` 和 `changes-readable` 用 `bare` 放在侧栏堆叠中。底部 `terminal-copy-release` 监听窗口选区事件，布局根的 `terminal_menu` 指向 `terminal-clipboard-menu`。Files 和 Changes 共用 `explorer-menu` 浮层和 PowerShell 启动器。

模块通过 `exec` 执行 Git，按需执行 Windows PowerShell 或 `sh` 列目录。Files 和 Changes 通过 `readTextFile` 读取用户工作目录内的文件，通过 `watchFolder` 观察改动。侧栏通过 `hc` 查询机器、终端或更新置顶标签。打开历史面板时经 Node.js 启动本机 `codex app-server`，用 stdio 的 `thread/list` 读取历史元数据，确认取消归档时调用 `thread/unarchive`。列表会检查原始工作目录是否存在。Explorer 启动器调用本机 Windows Shell 打开目录或选中文件。模块源码没有独立的网络请求。

`recovery/` 收录可选的 Windows 安装模板和 PowerShell 脚本。安装器可在目标用户目录合并 Agent 钩子和 Core 设置。恢复脚本使用 Herdr 的终端恢复协议和本机恢复记录。直接复制布局和模块时，Codex 历史可以用原生 `resume` 打开会话。

## Watch out

适配基准为 Herdr App 0.1.20 和 Core 0.1.23。复制 `layouts/` 和各 `mods/<name>/`，自带的 Herdr 模块由目标 App 提供。若安装时改模块名，也要更新自引用的浮层名称、资源路径和脚本路径。

Explorer 只用于本机可识别的 Windows 路径。Git 根目录取被点击 Space 的终端仓库，避免误打开 Space 默认启动目录。终端应用捕获鼠标时，可用 Herdr 的 Shift 拖动选区。Codex 内联历史依赖本机 `node` 和 `codex`。配套重启恢复需要 PowerShell 7 和已安装、已配置的 Agent。

## Done when

- 七个自定义模块都通过 `herdr-app check`。切换到 `herdr-readable` 后正常渲染。
- 能搜索多页和已归档的 Codex 会话，切换两种时间排序，并按选中的会话 ID 打开。
- 长 diff 行换行时行号、文字和底色对齐，Markdown 能开预览。
- Windows 终端选区释放后可从剪贴板取出文字，右键 Copy 和 Paste 可用。
- Spaces 默认目录在仓库外、终端位于仓库子目录时，菜单仍打开仓库根。Files 文件被选中，Changes 已删除文件定位到仍存在的父目录。
