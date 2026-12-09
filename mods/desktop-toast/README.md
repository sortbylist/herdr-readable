# Herdr 桌面提醒

Herdr 在后台或最小化时，`herdr-readable` 用 PowerShell 和 WPF 在 Windows 主屏幕右上角显示符合条件的桌面通知。卡片出现时保留当前应用的焦点。点 **View** 或卡片正文会尝试激活发出通知的 Herdr 窗口。带跳转动作的通知也会执行原有动作。点 **Dismiss** 关闭卡片。

## 方案 A · PowerShell 与 WPF

布局根节点通过 `"toast": "desktop-toast"` 启用。开发在 `mods/desktop-toast/` 进行，运行副本位于 `%USERPROFILE%/.config/herdr-app/mods/desktop-toast/`，设置了 `HERDR_APP_HOME` 时以它为准。安装脚本会复制整个 mod。开发时可直接同步已修改的文件，再运行 `herdr-app check <mod 目录>`。

- Herdr 在后台或最小化时，桌面提醒优先交给常驻 worker。首次通知会启动 worker；第一张走 `notify.ps1` 的一次性回退，worker 就绪后后续卡片走常驻路径。本机实测冷启动约 1.6 秒，热路径约 0.3–0.6 秒。
- 参照本机 Zed 的右上角通知位置，卡片在右上角向下排列：最新在最下方、旧卡依次向上。超过三张时，新卡进入最下方，最上方最旧的卡片关闭，其余整体上移；任意卡片关闭后，其余卡片重新贴顶排列。
- worker 位于 `mods/desktop-toast/worker.ps1`，由 `launch-worker.ps1` 启动。状态和日志在 `data/desktop-toast`：`worker.json` 心跳、`worker.log` 日志、`worker.stdout.log` / `worker.stderr.log` 启动日志。切换 layout 或 `herdr-app` 退出时 worker 退出；它跟随 `herdr-app`，不跟随 `herdr-core`。其他情况下 20 分钟无活动或写入 `worker.stop` 后退出；心跳缺失或过期时回退一次性脚本并重启 worker。
- 图标优先使用通知自带的 `icon`；没有时使用终端/Agent 的 `program.icon`；普通终端使用 `icons/shell.svg`；都没有时使用状态圆点兜底。支持 app home 下的 SVG 和 PNG，SVG 由内置的最小渲染器绘制。
- worker 自己执行 View 的跳转动作，因此桌面卡片可以活过应用内 toast。应用内 toast 在桌面卡片显示后关闭。Herdr 在前台时只显示应用内提醒；切回 Herdr 时，尚未处理的桌面卡片会收起。侧栏的 **Done** 卡片可继续保留，点击卡片可回到对应 Agent。
- 桌面卡片取标题和正文的首行，分别最多显示 160 和 240 个字符，省略内容时加 `...`。应用内通知继续使用原文、位置和超时。
- 后台可显示带跳转动作的提醒和 `level: "error"` 的错误。没有跳转动作的错误点 **View** 后只激活 Herdr。Agent 等待输入的错误会按等待状态显示并跳回对应窗格。机器登录提示和无跳转动作的普通提示留在应用内。
- 桌面同时显示最多三张卡片，实际数量取决于主屏幕工作区高度。满位时按上面的顺序关闭最旧卡片；被替换的通知继续使用原本的应用内超时。
- 桌面卡片在 Herdr 原通知过期前收起。Herdr 0.1.21 的完成通知默认 5 秒，等待输入默认 8 秒，宿主显式传入的 `timeout` 单位为毫秒。启动 PowerShell 和 WPF 的时间也计入期限，剩余时间过短时只显示应用内通知。
- 优先用 `pwsh.exe`，不可用时尝试 `powershell.exe`。PowerShell 7 直接从父进程定位 Herdr，Windows PowerShell 通过 CIM 定位。脚本遵循各自的执行策略。Windows 可能拒绝将 Herdr 切到前台，这时 View 仍会执行会话跳转动作。若原通知已关闭，桌面卡片会按自己的计时收起，View 的会话动作随原通知取消。

### 本机验证与回退

用一条会产生跳转动作的 Agent 通知验证完整流程。切到其他应用，等待 Agent 完成，再点 **View** 检查是否回到对应会话。单独检查 WPF 渲染可以在 PowerShell 运行以下命令。

```powershell
$json = '{"title":"桌面通知测试","body":"8 秒后关闭","level":"success","seconds":8,"hasAction":false}'
$hex = -join ([Text.Encoding]::UTF8.GetBytes($json) | ForEach-Object { $_.ToString('x2') })
$root = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE '.config/herdr-app' }
pwsh -NoProfile -Sta -File (Join-Path $root 'mods/desktop-toast/notify.ps1') -PayloadHex $hex
```

正常超时或点击 **Dismiss** 会输出 `dismiss`。桌面启动失败时可从 Herdr 日志搜索 `desktop-toast`。删除 `herdr-readable.json` 根节点的 `"toast": "desktop-toast"` 即可恢复自带呈现。

## 方案 B · 升级为 C# WPF 通知程序

当 PowerShell 启动延迟可感知，或需要在多个显示器上排队和堆叠时，可以把 WPF 窗口迁到一个独立的 C# 程序。Herdr 继续使用同一布局和 mod，跳转动作仍由 `main.js` 执行。

1. 在仓库根运行 `dotnet new wpf -n HerdrNotifier -o tools/HerdrNotifier`。将 `notify.ps1` 的 XAML 和交互移到 `CardWindow.xaml`，把 DPI、多屏和队列状态集中到 WPF Dispatcher。默认 XAML 会编译进程序集，若希望发布后可调色或调整尺寸，可外置 JSON 样式配置。
2. 保留 `exec` 能直接调用的命令行协议。每次运行 `HerdrNotifier.exe -PayloadHex <hex>`，参数是 UTF-8 JSON 的十六进制表示，字段为 `title`、`body`、`level`、`deadlineMs` 和 `hasAction`。`deadlineMs` 是 UTC Unix 毫秒时间戳，窗口必须在该时刻前关闭。程序在 stdout 返回一行 `view`、`view-background`、`dismiss` 或 `unavailable`。错误写 stderr，并以非零状态退出。Herdr 的 `exec()` 接口通过 argv 传参。
3. 先让程序按每条通知启动，验证现有回调。需要常驻时，再用当前用户和桌面会话范围的互斥量做单实例，用双向命名管道提交卡片。为每条通知分配请求 ID。每次由 `exec` 启动的客户端保留连接，等到自己的卡片关闭，再将该卡结果写回该次调用的 stdout。管道只允许当前用户连接。通知进程只接收要展示的数据、来源进程或窗口标识，跳转指令留在 Herdr。
4. 修改 `main.js` 的桌面调用为该程序，保留 PowerShell 与应用内回退。用 `dotnet publish -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true` 生成面向 x64 的产物，再扩展安装脚本把产物复制到 mod 的运行目录。若选择 `--self-contained false`，目标机需要对应版本的 .NET Desktop Runtime。ARM64 需要单独以 `win-arm64` 发布。
5. 验证后台弹窗、View 路由到来源实例、Dismiss、超时、并发、不同 DPI 及宿主退出重启。至少验证一次常驻进程故障后仍能回退到现有通知。可用同一批样例比较两种实现的启动耗时。

要回退到方案 A，把 `main.js` 的桌面调用切回 `notify.ps1`。布局中的 `toast` 配置可以继续使用。
