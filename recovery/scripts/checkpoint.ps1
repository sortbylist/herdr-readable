function Get-HerdrSessionCheckpointPath([string] $Terminal = $env:HC_TERMINAL_ID) {
    if ($Terminal -notmatch '^t[0-9a-z]+$') { return }
    $core = if ($env:HC_SESSION) { $env:HC_SESSION } else { 'default' }
    if ($core -notmatch '^[a-zA-Z0-9_-]{1,64}$') { return }
    Join-Path $PSScriptRoot "checkpoints\$core\$Terminal.json"
}

function Get-HerdrCheckpointTerminal {
    try {
        $terminal = & hc.exe get $env:HC_TERMINAL_ID 2>$null | ConvertFrom-Json
        if ($LASTEXITCODE -eq 0 -and $terminal.created_ms -gt 0 -and $terminal.pid -gt 0) { $terminal }
    } catch {}
}

function Save-HerdrSessionCheckpoint([string] $Agent, [string] $Session, [string] $Folder, [int] $Owner) {
    $path = Get-HerdrSessionCheckpointPath
    if (!$path) { return }
    $terminal = Get-HerdrCheckpointTerminal
    if (!$terminal) { return }
    $process = Get-Process -Id $Owner -ErrorAction SilentlyContinue
    if (!$process) { return }
    $record = @{
        terminal = $env:HC_TERMINAL_ID; created = $terminal.created_ms; shell = $terminal.pid
        agent = $Agent; session = $Session; folder = $Folder
        owner = $Owner; ownerStarted = [string]$process.StartTime.ToUniversalTime().Ticks
    }
    if ($Agent -eq 'codex' -and $env:CODEX_HOME -and [IO.Path]::IsPathFullyQualified($env:CODEX_HOME)) {
        $record.codexHome = $env:CODEX_HOME
    }
    $temp = "$path.$PID.tmp"
    try {
        $null = [IO.Directory]::CreateDirectory((Split-Path -Parent $path))
        [IO.File]::WriteAllText($temp, ($record | ConvertTo-Json -Compress))
        [IO.File]::Move($temp, $path, $true)
    } catch {
        [IO.File]::Delete($temp)
    }
}

function Read-HerdrSessionCheckpoint([string] $Path) {
    if (![IO.File]::Exists($Path)) { return }
    try { Get-Content -Raw -LiteralPath $Path -ErrorAction Stop | ConvertFrom-Json }
    catch {}
}

function Remove-HerdrSessionCheckpoint([string] $Path, [long] $Shell) {
    $record = Read-HerdrSessionCheckpoint $Path
    if ($record -and $record.shell -eq $Shell) {
        try { [IO.File]::Delete($Path) } catch {}
    }
}
