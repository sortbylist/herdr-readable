param(
    [string] $Previous,
    [ValidatePattern('^t[0-9a-z]+(?:,t[0-9a-z]+)*$')] [string] $RebuiltShells,
    [ValidatePattern('^\d+$')] [string] $Runtime
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot 'checkpoint.ps1')
. (Join-Path $PSScriptRoot 'codex-locks.ps1')

function Get-CoreJson {
    $value = & hc.exe --json @args
    if ($LASTEXITCODE -ne 0) { throw "Herdr Core request failed" }
    $value | ConvertFrom-Json
}

function Get-TerminalIdentity($Terminal) {
    $shell = Get-Process -Id $Terminal.pid -ErrorAction SilentlyContinue
    if ($shell) { "$($Terminal.created_ms):$($Terminal.pid):$($shell.StartTime.ToUniversalTime().Ticks)" }
}

function Get-ClaudeSessionFile([string] $Session) {
    $config = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }
    $projects = Join-Path $config 'projects'
    if (![IO.Directory]::Exists($projects)) { return }
    $matches = @(Get-ChildItem -LiteralPath $projects -Directory | ForEach-Object {
        $file = Join-Path $_.FullName "$Session.jsonl"
        if ([IO.File]::Exists($file)) { $file }
    })
    if ($matches.Count -eq 1) { $matches[0] }
}

$claudeAgents = $null
function Get-ClaudeAgent([int] $Owner) {
    if ($null -eq $script:claudeAgents) {
        $script:claudeAgents = @{}
        try {
            foreach ($entry in @(& claude agents --json 2>$null | ConvertFrom-Json)) {
                if ($entry.kind -eq 'interactive' -and $entry.pid -and $entry.sessionId) {
                    $script:claudeAgents[[int]$entry.pid] = $entry
                }
            }
        } catch {}
    }
    $script:claudeAgents[$Owner]
}

$status = Get-CoreJson server status
$coreStart = (Get-Process -Id $status.pid).StartTime.ToUniversalTime()
$runtime = $coreStart.Ticks.ToString()
if ($RebuiltShells) {
    if ($Runtime -ne $runtime) { throw 'Herdr Core restarted during recovery cleanup' }
    $started = ([DateTimeOffset]$coreStart).ToUnixTimeMilliseconds()
    $rebuilt = @(foreach ($address in $RebuiltShells.Split(',')) {
        try { $terminal = Get-CoreJson get $address } catch { continue }
        if ($terminal.state -ne 'live' -or $terminal.status -or $terminal.reported -or
            !$terminal.created_ms -or $terminal.created_ms -ge $started) { continue }
        $shell = Get-Process -Id $terminal.pid -ErrorAction SilentlyContinue
        if ($shell -and $shell.ProcessName -in @('pwsh', 'powershell') -and $shell.StartTime.ToUniversalTime() -ge $coreStart) {
            $address
        }
    })
    if ((Get-CoreJson server status).pid -ne $status.pid) { throw 'Herdr Core restarted during recovery cleanup' }
    ConvertTo-Json -InputObject $rebuilt -Compress
    return
}

$listing = Get-CoreJson ls
$previousAddresses = @($Previous -split ',')
$liveAddresses = @($listing.terminals | Where-Object { $_.state -eq 'live' } | ForEach-Object address)
$terminals = @{}
$records = @()
$parents = $null
$locksByHome = @{}
foreach ($item in $listing.terminals) {
    if ($item.address -notmatch '^t[0-9a-z]+$' -or $item.state -ne 'live' -or
        (!$item.status -and $item.address -notin $previousAddresses)) { continue }
    $terminal = Get-CoreJson get $item.address
    if ($terminal.state -ne 'live' -or !$terminal.labels.'herdr.space' -or !$terminal.labels.'herdr.tab') { continue }
    $identity = Get-TerminalIdentity $terminal
    if (!$identity) { continue }
    $terminals[$item.address] = @{
        shell = $terminal.pid; identity = $identity; app = $terminal.status.app
        space = $terminal.labels.'herdr.space'; tab = $terminal.labels.'herdr.tab'
    }
    $checkpoint = Read-HerdrSessionCheckpoint (Get-HerdrSessionCheckpointPath $terminal.address)
    $matchingCheckpoint = $checkpoint -and $checkpoint.created -eq $terminal.created_ms -and $checkpoint.shell -eq $terminal.pid
    $saved = $null
    if ($terminal.status.app -eq 'codex') {
        if ($null -eq $parents) { $parents = Get-HerdrProcessTree }
        $homePath = if ($matchingCheckpoint) { $checkpoint.codexHome }
        $sessions = @(Find-HerdrCodexSession $terminal $homePath $parents $locksByHome)
        if ($sessions.Count -gt 1) {
            # Resuming a thread recreates its lock, so the newest lock belongs to the thread on screen.
            $sessions = @($sessions | Sort-Object -Property lockCreated -Descending)
            $sessions = if ($sessions[0].lockCreated -eq $sessions[1].lockCreated) { @() } else { @($sessions[0]) }
        }
        if ($sessions.Count -eq 1) { $saved = $sessions[0] }
    } elseif ($terminal.status.app -in @('claude-code','claude')) {
        $session = $null
        $folder = $null
        $file = $null
        $agent = if ($terminal.foreground.pid) { Get-ClaudeAgent ([int]$terminal.foreground.pid) }
        if ($agent -and $agent.sessionId -match '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') {
            $file = Get-ClaudeSessionFile $agent.sessionId
            if ($file) { $session = $agent.sessionId; $folder = $agent.cwd }
        }
        if (!$session -and $matchingCheckpoint -and $checkpoint.agent -eq 'claude' -and
            $checkpoint.session -match '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') {
            $owner = Get-Process -Id $checkpoint.owner -ErrorAction SilentlyContinue
            if ($owner -and [string]$owner.StartTime.ToUniversalTime().Ticks -eq $checkpoint.ownerStarted) {
                $file = Get-ClaudeSessionFile $checkpoint.session
                if ($file) { $session = $checkpoint.session; $folder = $checkpoint.folder }
            }
        }
        if ($session) {
            $saved = [pscustomobject]@{ agent = 'claude'; session = $session; folder = $folder; file = $file }
        }
    } elseif ($terminal.status.app -eq 'pi' -and $checkpoint -and $checkpoint.agent -eq 'pi' -and
        $checkpoint.session -and [IO.File]::Exists([string]$checkpoint.file) -and $checkpoint.pid) {
        # The Pi extension records the session it opened; trust it only while that process sits under this terminal.
        if ($null -eq $parents) { $parents = Get-HerdrProcessTree }
        $ancestor = $parents[[int]$checkpoint.pid]
        for ($depth = 0; $ancestor -and $depth -lt 16; $depth++) {
            if ($ancestor.ProcessId -eq $terminal.pid) {
                $saved = [pscustomobject]@{ agent = 'pi'; session = $checkpoint.session; folder = $checkpoint.folder; file = $checkpoint.file }
                break
            }
            $ancestor = $parents[[int]$ancestor.ParentProcessId]
        }
    }
    if ($saved) {
        $place = $terminal.labels.where -split ' / ', 2
        $tabName = if ($place.Count -eq 2 -and $place[1] -notmatch '^(?:\d+|codex|claude code|terminal|pwsh)$') { $place[1] }
        $records += @{
            agent = $saved.agent; session = $saved.session; folder = $saved.folder; file = $saved.file
            codexHome = $saved.codexHome; terminal = $terminal.address; shell = $terminal.pid; identity = $identity
            space = $terminal.labels.'herdr.space'; tab = $terminal.labels.'herdr.tab'
            status = $terminal.status.state; since = $terminal.status_ms; pinned = [bool]$terminal.labels.'herdr.pinned'
            title = $terminal.name ?? $tabName ?? $terminal.title
        }
    }
}
if ((Get-CoreJson server status).pid -ne $status.pid) { throw 'Herdr Core restarted during session discovery' }
@{ core = $status.core.id; runtime = $runtime; live = $liveAddresses; terminals = $terminals; records = $records } |
    ConvertTo-Json -Depth 5 -Compress
