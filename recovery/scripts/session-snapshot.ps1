param(
    [string] $Previous,
    [ValidatePattern('^t[0-9a-z]+$')] [string] $CheckShell,
    [ValidatePattern('^\d+:\d+:\d+$')] [string] $Identity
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

if ($CheckShell) {
    $terminal = Get-CoreJson get $CheckShell
    $result = 'used'
    if ($terminal.state -eq 'live' -and !$terminal.status -and !$terminal.reported -and $terminal.keep -and
        (Get-TerminalIdentity $terminal) -eq $Identity) {
        if (!$terminal.foreground) {
            $result = 'waiting'
        } elseif ($terminal.foreground.pid -eq $terminal.pid -and $terminal.foreground.name -match '^(pwsh|powershell)(\.exe)?$' -and
            !(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($terminal.pid)")) {
            $screen = Get-CoreJson read $CheckShell --lines 12
            $marker = '(?m)^-- the program above ended; this is a new shell --[ \t]*\r?$'
            $parts = $screen.text -split $marker, 2
            if ($screen.complete) {
                $inputText = $parts[-1].Trim()
                if (!$inputText) { $result = 'waiting' }
                elseif ($inputText -ieq "PS $($terminal.foreground.cwd)>") { $result = 'empty' }
            }
        }
    }
    @{ shell = $result } | ConvertTo-Json -Compress
    return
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
$listing = Get-CoreJson ls
$runtime = (Get-Process -Id $status.pid).StartTime.ToUniversalTime().Ticks.ToString()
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
