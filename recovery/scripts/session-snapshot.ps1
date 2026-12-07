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

function Get-ClaudeSessionFile($Checkpoint) {
    $config = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }
    $projects = Join-Path $config 'projects'
    if (![IO.Directory]::Exists($projects)) { return }
    $matches = @(Get-ChildItem -LiteralPath $projects -Directory | ForEach-Object {
        $file = Join-Path $_.FullName "$($Checkpoint.session).jsonl"
        if ([IO.File]::Exists($file)) { $file }
    })
    if ($matches.Count -eq 1) { $matches[0] }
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
        if ($sessions.Count -eq 1) { $saved = $sessions[0] }
    } elseif ($terminal.status.app -in @('claude-code','claude') -and $matchingCheckpoint -and $checkpoint.agent -eq 'claude' -and
        $checkpoint.session -match '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') {
        $owner = Get-Process -Id $checkpoint.owner -ErrorAction SilentlyContinue
        if ($owner -and [string]$owner.StartTime.ToUniversalTime().Ticks -eq $checkpoint.ownerStarted) {
            $file = Get-ClaudeSessionFile $checkpoint
            if ($file) {
                $saved = [pscustomobject]@{ agent = 'claude'; session = $checkpoint.session; folder = $checkpoint.folder; file = $file }
            }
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
