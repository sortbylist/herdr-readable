param([string] $Session)

$ErrorActionPreference = 'Stop'
$folder = (Get-Location).ProviderPath
$resumeArgs = @('resume')
if ($Session) {
    if ($Session -notmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') {
        throw 'Invalid Codex session ID'
    }
    $resumeArgs += $Session
}

$saved = $false
if ($env:HC_TERMINAL_ID -and $env:OSC7577_TOKEN) {
    . (Join-Path $PSScriptRoot 'frame.ps1')
    . (Join-Path $PSScriptRoot 'checkpoint.ps1')
    $shell = (Get-Command pwsh.exe -ErrorAction Stop).Source
    $restore = @($shell, '-NoLogo', '-NoProfile', '-File', $PSCommandPath)
    if ($Session) { $restore += @('-Session', $Session) }
    $frame = New-HerdrResumeFrame -Owner $PID -Command $restore -Folder $folder
    if ($frame) {
        [Console]::Write($frame)
        [Console]::Out.Flush()
        $saved = $true
    }
    if ($Session) { Save-HerdrCodexCheckpoint $Session $folder }
}

try {
    & codex --no-daemon @resumeArgs
} finally {
    if ($saved) {
        [Console]::Write((New-HerdrResumeFrame -Owner $PID))
        [Console]::Out.Flush()
        $checkpoint = Get-HerdrSessionCheckpointPath
        if ($checkpoint) {
            $terminal = Get-HerdrCheckpointTerminal
            if ($terminal.pid) { Remove-HerdrCodexCheckpoint $checkpoint $terminal.pid }
        }
    }
}
