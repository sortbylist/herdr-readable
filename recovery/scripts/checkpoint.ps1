function Get-HerdrSessionCheckpointPath {
    if ($env:HC_TERMINAL_ID -notmatch '^t[0-9a-z]+$' -or $env:OSC7577_TOKEN -notmatch '^[0-9a-f]{32}$') { return }
    $core = if ($env:HC_SESSION) { $env:HC_SESSION } else { 'default' }
    if ($core -notmatch '^[a-zA-Z0-9_-]{1,64}$') { return }
    Join-Path $PSScriptRoot "checkpoints\$core\$($env:HC_TERMINAL_ID).json"
}

function Get-HerdrCheckpointTerminal {
    try {
        $terminal = & hc.exe get $env:HC_TERMINAL_ID 2>$null | ConvertFrom-Json
        if ($LASTEXITCODE -eq 0 -and $terminal.created_ms -gt 0 -and $terminal.pid -gt 0) { $terminal }
    } catch {}
}

function Save-HerdrCodexCheckpoint([string] $Session, [string] $Folder) {
    $path = Get-HerdrSessionCheckpointPath
    if (!$path) { return }
    $terminal = Get-HerdrCheckpointTerminal
    if (!$terminal.keep) { return }
    $record = @{
        terminal = $env:HC_TERMINAL_ID; created = $terminal.created_ms; shell = $terminal.pid
        session = $Session; folder = $Folder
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

function Read-HerdrCodexCheckpoint([string] $Path) {
    if (![IO.File]::Exists($Path)) { return }
    try { Get-Content -Raw -LiteralPath $Path -ErrorAction Stop | ConvertFrom-Json }
    catch {}
}

function Remove-HerdrCodexCheckpoint([string] $Path, [long] $Shell) {
    $record = Read-HerdrCodexCheckpoint $Path
    if ($record -and $record.shell -eq $Shell) {
        try { [IO.File]::Delete($Path) } catch {}
    }
}
