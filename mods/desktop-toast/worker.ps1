#requires -Version 5.1
<#
  Resident WPF notification worker. It owns the ordered card stack and the
  notification action, so cards can outlive the transient Herdr toast overlay.
#>
param(
    [Parameter(Mandatory = $true)][string]$AppHome,
    [Parameter(Mandatory = $true)][string]$DataDir
)

$ErrorActionPreference = 'Stop'
$env:HERDR_APP_HOME = $AppHome

. (Join-Path $PSScriptRoot 'card.ps1')
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Xaml
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HerdrToastForeground {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
}
'@

$script:WorkerVersion = 1
$script:DataDir = $DataDir
$script:Inbox = Join-Path $DataDir 'inbox'
$script:Shown = Join-Path $DataDir 'shown'
$script:Unavailable = Join-Path $DataDir 'unavailable'
$script:Failed = Join-Path $DataDir 'error'
$script:Cancel = Join-Path $DataDir 'cancel'
$script:WorkerFile = Join-Path $DataDir 'worker.json'
$script:StopFile = Join-Path $DataDir 'worker.stop'
$script:LogFile = Join-Path $DataDir 'worker.log'
$script:StartedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$script:LastHeartbeat = [DateTimeOffset]::MinValue
$script:LastActivity = [DateTimeOffset]::UtcNow
$script:Cards = [System.Collections.Generic.List[object]]::new()
$script:CardLifetimeMs = 6 * 60 * 60 * 1000
$script:Layout = $null
try {
    $shared = Get-Content -Raw -LiteralPath (Join-Path $AppHome 'shared.json') | ConvertFrom-Json
    $script:Layout = [string]$shared.layout
} catch {
}
$script:WatchApp = Test-Path -LiteralPath (Join-Path $AppHome 'herdr-app.sock')
$script:NextLifecycle = [DateTimeOffset]::UtcNow.AddSeconds(5)
$script:NextForeground = [DateTimeOffset]::UtcNow

foreach ($directory in @($script:Inbox, $script:Shown, $script:Unavailable, $script:Failed, $script:Cancel)) {
    $null = New-Item -ItemType Directory -Path $directory -Force
}

function Write-WorkerLog([string]$message) {
    try {
        Add-Content -LiteralPath $script:LogFile -Value ("{0:o} {1}" -f [DateTimeOffset]::Now, $message) -Encoding utf8
    } catch {
    }
}

function Write-JsonAtomic([string]$path, $value) {
    $temporary = "$path.$PID.$([Guid]::NewGuid().ToString('N')).tmp"
    [IO.File]::WriteAllText($temporary, ($value | ConvertTo-Json -Compress -Depth 20), [Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporary -Destination $path -Force
}

function Write-WorkerState {
    $now = [DateTimeOffset]::UtcNow
    if (($now - $script:LastHeartbeat).TotalSeconds -lt 5 -and (Test-Path -LiteralPath $script:WorkerFile)) { return }
    $script:LastHeartbeat = $now
    Write-JsonAtomic $script:WorkerFile ([pscustomobject]@{
        version = $script:WorkerVersion
        pid = $PID
        appHome = $AppHome
        startedAt = $script:StartedAt
        heartbeat = $now.ToUnixTimeMilliseconds()
    })
}

function Write-Marker([string]$directory, [string]$id, $value) {
    Write-JsonAtomic (Join-Path $directory "$id.json") $value
}

$sha = [Security.Cryptography.SHA256]::Create()
try {
    $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($AppHome))
    $hash = -join ($bytes | ForEach-Object { $_.ToString('x2') })
} finally {
    $sha.Dispose()
}
$mutexName = 'Local\HerdrReadableToastWorker-' + $hash.Substring(0, 24)
$mutex = [Threading.Mutex]::new($false, $mutexName)
$owned = $false
try {
    $owned = $mutex.WaitOne(0)
} catch [Threading.AbandonedMutexException] {
    $owned = $true
}
if (!$owned) {
    $mutex.Dispose()
    return
}

$script:HerdrApp = (Get-Command herdr-app.exe -ErrorAction Stop).Source
$script:Application = [Windows.Application]::new()
$script:Application.ShutdownMode = 'OnExplicitShutdown'
$script:Margin = 24
$script:Pitch = 116
$script:Area = [Windows.SystemParameters]::WorkArea
$script:MaxCards = 1

function Update-Positions {
    $script:Area = [Windows.SystemParameters]::WorkArea
    $script:MaxCards = 1
    $count = $script:Cards.Count
    for ($index = 0; $index -lt $count; $index++) {
        $card = $script:Cards[$index]
        $card.Window.Left = $script:Area.Right - $card.Window.Width - $script:Margin
        $card.Window.Top = $script:Area.Top + $script:Margin + $index * $script:Pitch
    }
}

function Remove-Card($card) {
    if ($script:Cards.Remove($card)) {
        Update-Positions
        $script:LastActivity = [DateTimeOffset]::UtcNow
    }
}

function Focus-Herdr {
    try {
        Start-Process -FilePath $script:HerdrApp -ErrorAction Stop
        Start-Sleep -Milliseconds 80
    } catch {
        Write-WorkerLog "focus failed: $_"
    }
}

function Invoke-CardAction($payload) {
    $action = $payload.action
    if (!$action -or !$action.name) { return }
    try {
        $json = if ($null -ne $action.args) { $action.args | ConvertTo-Json -Compress -Depth 20 } else { '{}' }
        $output = & $script:HerdrApp 'do' $action.name $json 2>&1
        if ($output) { Write-WorkerLog "action $($action.name): $($output -join ' ')" }
    } catch {
        Write-WorkerLog "action failed: $_"
    }
}

function Close-Card($card, [bool]$view) {
    if ($card.Closing) { return }
    $card.Closing = $true
    if ($view) {
        Focus-Herdr
        Invoke-CardAction $card.Payload
    }
    try {
        $card.Window.Close()
    } catch {
    }
}

function Add-Card($payload, [string]$id) {
    $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $script:CardLifetimeMs

    Update-Positions
    if ($script:MaxCards -le 0) {
        Write-Marker $script:Unavailable $id ([pscustomobject]@{ id = $id; reason = 'no slot' })
        return
    }
    while ($script:Cards.Count -ge $script:MaxCards) {
        $oldest = $script:Cards[0]
        if ($oldest.Closing) { break }
        Close-Card $oldest $false
    }

    try {
        $toast = New-ToastWindow -Payload $payload
    } catch {
        Write-Marker $script:Failed $id ([pscustomobject]@{ id = $id; message = [string]$_ })
        return
    }

    $card = [pscustomobject]@{
        Id = $id
        Window = $toast.Window
        Card = $toast.Card
        ViewButton = $toast.ViewButton
        DismissButton = $toast.DismissButton
        Payload = $payload
        Deadline = $deadline
        Closing = $false
    }
    $toast.Window.Tag = $card
    $toast.Card.Tag = $card
    $toast.ViewButton.Tag = $card
    $toast.DismissButton.Tag = $card
    $toast.ViewButton.Add_Click({ param($sender, $event) Close-Card $sender.Tag $true })
    $toast.Card.Add_MouseLeftButtonUp({ param($sender, $event) Close-Card $sender.Tag $true })
    $toast.DismissButton.Add_Click({ param($sender, $event) Close-Card $sender.Tag $false })
    $toast.Window.Add_Closed({ param($sender, $event) Remove-Card $sender.Tag })
    $toast.Window.Add_PreviewKeyDown({
        param($sender, $event)
        if ($event.Key -eq 'Escape') {
            $event.Handled = $true
            Close-Card $sender.Tag $false
        }
    })

    $script:Cards.Add($card)
    Update-Positions
    try {
        $toast.Window.Show()
        Write-Marker $script:Shown $id ([pscustomobject]@{ id = $id; pid = $PID; shownAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() })
        $script:LastActivity = [DateTimeOffset]::UtcNow
    } catch {
        Write-Marker $script:Failed $id ([pscustomobject]@{ id = $id; message = [string]$_ })
        Remove-Card $card
        try { $toast.Window.Close() } catch {}
    }
}

function Process-Inbox {
    $files = @(Get-ChildItem -LiteralPath $script:Inbox -Filter '*.json' -ErrorAction SilentlyContinue)
    if (!$files.Count) { return }
    $requests = @()
    foreach ($file in $files) {
        try {
            $payload = Get-Content -Raw -LiteralPath $file.FullName | ConvertFrom-Json
            $requests += [pscustomobject]@{
                File = $file
                Id = [IO.Path]::GetFileNameWithoutExtension($file.Name)
                Payload = $payload
                CreatedAt = if ($payload.createdAt) { [long]$payload.createdAt } else { [long]0 }
            }
        } catch {
            Write-WorkerLog "invalid request $($file.Name): $_"
            Remove-Item -LiteralPath $file.FullName -Force -ErrorAction SilentlyContinue
        }
    }
    foreach ($request in ($requests | Sort-Object CreatedAt)) {
        $cancel = Join-Path $script:Cancel "$($request.Id).json"
        if (Test-Path -LiteralPath $cancel) {
            Remove-Item -LiteralPath $request.File.FullName -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $cancel -Force -ErrorAction SilentlyContinue
            continue
        }
        Remove-Item -LiteralPath $request.File.FullName -Force -ErrorAction SilentlyContinue
        Add-Card $request.Payload $request.Id
        $script:LastActivity = [DateTimeOffset]::UtcNow
    }
}

function Expire-Cards {
    foreach ($card in @($script:Cards)) {
        if ($card.Deadline -ne [long]::MaxValue -and [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $card.Deadline) {
            Close-Card $card $false
        }
    }
}

function Test-HerdrForeground {
    $window = [HerdrToastForeground]::GetForegroundWindow()
    $processId = 0
    [void][HerdrToastForeground]::GetWindowThreadProcessId($window, [ref]$processId)
    if (!$processId) { return $false }
    $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
    return $process -and $process.ProcessName -eq 'herdr-app'
}

function Test-WorkerLifecycle {
    $now = [DateTimeOffset]::UtcNow
    if ($now -lt $script:NextLifecycle) { return $true }
    $script:NextLifecycle = $now.AddSeconds(5)
    if ($script:Layout) {
        try {
            $shared = Get-Content -Raw -LiteralPath (Join-Path $AppHome 'shared.json') | ConvertFrom-Json
            if ($shared.layout -and [string]$shared.layout -ne $script:Layout) {
                Write-WorkerLog "layout changed from $($script:Layout) to $($shared.layout)"
                return $false
            }
        } catch {
        }
    }
    if ($script:WatchApp) {
        $socket = $null
        try {
            $socket = [Net.Sockets.Socket]::new([Net.Sockets.AddressFamily]::Unix, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Unspecified)
            $socket.Connect([Net.Sockets.UnixDomainSocketEndPoint]::new((Join-Path $AppHome 'herdr-app.sock')))
            if (!$socket.Connected) { return $false }
        } catch {
            Write-WorkerLog 'Herdr app socket is gone'
            return $false
        } finally {
            if ($socket) { $socket.Dispose() }
        }
    }
    return $true
}

$poll = [Windows.Threading.DispatcherTimer]::new()
$poll.Interval = [TimeSpan]::FromMilliseconds(100)
$poll.Add_Tick({
    try {
        Process-Inbox
        Expire-Cards
        Write-WorkerState
        if ($script:Cards.Count -and [DateTimeOffset]::UtcNow -ge $script:NextForeground) {
            $script:NextForeground = [DateTimeOffset]::UtcNow.AddMilliseconds(500)
            if (Test-HerdrForeground) {
                foreach ($card in @($script:Cards)) { Close-Card $card $false }
            }
        }
        if (!(Test-WorkerLifecycle)) {
            $script:Application.Shutdown()
            return
        }
        if (Test-Path -LiteralPath $script:StopFile) {
            Remove-Item -LiteralPath $script:StopFile -Force -ErrorAction SilentlyContinue
            $script:Application.Shutdown()
        }
    } catch {
        Write-WorkerLog "worker tick failed: $_"
    }
})

$cleanup = [Windows.Threading.DispatcherTimer]::new()
$cleanup.Interval = [TimeSpan]::FromMinutes(1)
$cleanup.Add_Tick({
    try {
        $cutoff = [DateTime]::UtcNow.AddMinutes(-5)
        foreach ($directory in @($script:Shown, $script:Unavailable, $script:Failed, $script:Cancel)) {
            Get-ChildItem -LiteralPath $directory -File -ErrorAction SilentlyContinue |
                Where-Object { $_.LastWriteTimeUtc -lt $cutoff } |
                Remove-Item -Force -ErrorAction SilentlyContinue
        }
    } catch {
        Write-WorkerLog "marker cleanup failed: $_"
    }
})

Write-WorkerState
$poll.Start()
$cleanup.Start()
try {
    [void]$script:Application.Run()
} finally {
    $poll.Stop()
    $cleanup.Stop()
    Remove-Item -LiteralPath $script:WorkerFile -Force -ErrorAction SilentlyContinue
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
