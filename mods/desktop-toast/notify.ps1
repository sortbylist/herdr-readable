#requires -Version 5.1
<#
  Draws one desktop notification card: borderless, always on top, no focus steal.
  Reports view, view-background, dismiss or unavailable on stdout.
  The caller owns the original Herdr action.

  -PayloadHex is the UTF-8 JSON payload as hex, so no quoting can break it.
#>
param(
    [Parameter(Mandatory = $true)][string]$PayloadHex,
    [ValidateSet('bottom-right', 'bottom-left', 'top-right', 'top-left')][string]$Position = 'top-right'
)

$ErrorActionPreference = 'Stop'

function ConvertFrom-Hex([string]$hex) {
    if ($hex.Length % 2 -ne 0 -or $hex.Length -gt 8192) { throw 'Invalid notification payload length' }
    $bytes = New-Object byte[] ($hex.Length / 2)
    for ($i = 0; $i -lt $bytes.Length; $i++) {
        $bytes[$i] = [Convert]::ToByte($hex.Substring($i * 2, 2), 16)
    }
    return [Text.Encoding]::UTF8.GetString($bytes)
}

$payload = ConvertFrom-Hex $PayloadHex | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace([string]$payload.title)) { throw 'Notification title is required' }
$script:expiresAt = if ($payload.deadlineMs) { [long]$payload.deadlineMs } else { [long]::MaxValue }
if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $script:expiresAt - 500) {
    Write-Output 'unavailable'
    return
}

Add-Type -Namespace Herdr -Name NotificationWindow -MemberDefinition @'
private const string Marker = "HerdrReadableDesktopToast";
private const int SlotMask = 7;
private delegate bool WindowCallback(IntPtr window, IntPtr state);
[DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr state);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetProp(IntPtr window, string name);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool SetProp(IntPtr window, string name, IntPtr value);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr RemoveProp(IntPtr window, string name);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint RegisterWindowMessage(string name);
[DllImport("user32.dll")] private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
[DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int command);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);

public static bool IsForeground(int processId) {
    int foregroundProcessId;
    return GetWindowThreadProcessId(GetForegroundWindow(), out foregroundProcessId) != 0
        && foregroundProcessId == processId;
}

public static bool Mark(IntPtr window, int slot) {
    return SetProp(window, Marker, new IntPtr((Environment.TickCount & ~SlotMask) | (slot + 1)));
}

public static void Unmark(IntPtr window) {
    RemoveProp(window, Marker);
}

public static int TakeSlot(int count, uint evictMessage) {
    var slots = new IntPtr[count];
    int now = Environment.TickCount & ~SlotMask;
    int oldestSlot = -1;
    uint oldestAge = 0;
    EnumWindows((window, state) => {
        int marker = GetProp(window, Marker).ToInt32();
        int slot = (marker & SlotMask) - 1;
        if (slot < 0 || slot >= count) return true;
        slots[slot] = window;
        uint age = unchecked((uint)(now - (marker & ~SlotMask)));
        if (oldestSlot < 0 || age > oldestAge) {
            oldestSlot = slot;
            oldestAge = age;
        }
        return true;
    }, IntPtr.Zero);

    int freeSlot = Array.IndexOf(slots, IntPtr.Zero);
    if (freeSlot >= 0 || oldestSlot < 0) return freeSlot;
    IntPtr oldest = slots[oldestSlot];
    IntPtr result;
    SendMessageTimeout(oldest, evictMessage, IntPtr.Zero, IntPtr.Zero, 2, 400, out result);
    return GetProp(oldest, Marker) == IntPtr.Zero ? oldestSlot : -1;
}
'@

function Find-SourceHerdrProcess {
    try {
        $process = Get-Process -Id $PID
        for ($hop = 0; $hop -lt 4; $hop++) {
            if ($PSVersionTable.PSVersion.Major -ge 7) {
                $process = $process.Parent
            } else {
                $parentId = (Get-CimInstance Win32_Process -Filter "ProcessId = $($process.Id)" -OperationTimeoutSec 2).ParentProcessId
                if (!$parentId) { return }
                $process = Get-Process -Id $parentId
            }
            if (!$process) { return }
            if ($process.ProcessName -eq 'herdr-app') { return $process }
        }
    } catch {
        # The originating process may have exited.
    }
}

$sourceHerdr = if ($payload.hasAction) { Find-SourceHerdrProcess }
if ($payload.backgroundOnly -and (!$sourceHerdr -or [Herdr.NotificationWindow]::IsForeground($sourceHerdr.Id))) {
    Write-Output 'unavailable'
    return
}

. (Join-Path $PSScriptRoot 'card.ps1')
$toast = New-ToastWindow -Payload $payload
$window = $toast.Window
$card = $toast.Card
$viewButton = $toast.ViewButton
$dismissButton = $toast.DismissButton

function Focus-SourceHerdrWindow([IntPtr]$handle) {
    if ($handle -eq [IntPtr]::Zero) { return $false }
    if ([Herdr.NotificationWindow]::IsIconic($handle)) {
        [void][Herdr.NotificationWindow]::ShowWindowAsync($handle, 9)
    }
    return [Herdr.NotificationWindow]::SetForegroundWindow($handle)
}

$script:outcome = 'dismiss'
function Set-ViewOutcome {
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $script:expiresAt) {
        $sourceWindow = if ($sourceHerdr -and !$sourceHerdr.HasExited) { $sourceHerdr.MainWindowHandle } else { [IntPtr]::Zero }
        $script:outcome = if (Focus-SourceHerdrWindow $sourceWindow) { 'view' } else { 'view-background' }
    }
    $window.Close()
}
$viewButton.Add_Click({ Set-ViewOutcome })
$card.Add_MouseLeftButtonUp({ Set-ViewOutcome })
$dismissButton.Add_Click({ $window.Close() })
$window.Add_PreviewKeyDown({
    param($sender, $event)
    if ($event.Key -eq 'Escape') {
        $event.Handled = $true
        $sender.Close()
    }
})

$seconds = [double]$payload.seconds
if ($seconds -le 0) { $seconds = 10 }
$timer = [System.Windows.Threading.DispatcherTimer]::new()
$timer.Interval = [TimeSpan]::FromMilliseconds(75)
$timer.Add_Tick({
    if ($payload.backgroundOnly -and ($sourceHerdr.HasExited -or [Herdr.NotificationWindow]::IsForeground($sourceHerdr.Id))) {
        $script:outcome = 'unavailable'
        $window.Close()
    } elseif ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $script:expiresAt) {
        $window.Close()
    }
})
$window.Add_Loaded({
    if (!$payload.deadlineMs) {
        $script:expiresAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + [long]([Math]::Min($seconds, 90) * 1000)
    }
    $timer.Start()
})

$area = [System.Windows.SystemParameters]::WorkArea
$margin = 24
$pitch = $window.Height + 10
$slotCount = [Math]::Max(0, [Math]::Min(3, [Math]::Floor(($area.Height - 2 * $margin + 10) / $pitch)))
$evictMessage = [Herdr.NotificationWindow]::RegisterWindowMessage('HerdrReadableDesktopToast.Evict')
$windowHandle = [IntPtr]::Zero
$evictHook = [Windows.Interop.HwndSourceHook]{
    param($handle, $message, $wParam, $lParam, [ref]$handled)
    if ($message -eq $evictMessage) {
        $handled.Value = $true
        $script:outcome = 'unavailable'
        $window.Close()
    }
    return [IntPtr]::Zero
}
$mutex = [System.Threading.Mutex]::new($false, 'Local\HerdrReadableDesktopToast.Admission')
$admitted = $false
try {
    try {
        $admitted = $mutex.WaitOne(400)
    } catch [System.Threading.AbandonedMutexException] {
        $admitted = $true
    }
    if (!$admitted -or !$evictMessage -or
        ($payload.backgroundOnly -and [Herdr.NotificationWindow]::IsForeground($sourceHerdr.Id)) -or
        [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $script:expiresAt - 500) {
        Write-Output 'unavailable'
        return
    }
    $slot = [Herdr.NotificationWindow]::TakeSlot($slotCount, $evictMessage)
    if ($slot -lt 0 -or [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $script:expiresAt - 500) {
        Write-Output 'unavailable'
        return
    }

    $offset = $slot * $pitch
    $window.Left = if ($Position.EndsWith('left')) { $area.Left + $margin } else { $area.Right - $window.Width - $margin }
    $window.Top = if ($Position.StartsWith('top')) { $area.Top + $margin + $offset } else { $area.Bottom - $window.Height - $margin - $offset }

    $app = [System.Windows.Application]::new()
    $app.ShutdownMode = 'OnMainWindowClose'
    $app.MainWindow = $window
    $windowHandle = [Windows.Interop.WindowInteropHelper]::new($window).EnsureHandle()
    [Windows.Interop.HwndSource]::FromHwnd($windowHandle).AddHook($evictHook)
    $window.Add_Closing({ [Herdr.NotificationWindow]::Unmark($windowHandle) })
    if (![Herdr.NotificationWindow]::Mark($windowHandle, $slot)) { throw 'Could not register desktop notification slot' }
    $window.Show()
} finally {
    if ($admitted) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}

try {
    [void]$app.Run()
} finally {
    $timer.Stop()
}

Write-Output $script:outcome
