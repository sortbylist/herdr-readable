. (Join-Path $PSScriptRoot 'checkpoint.ps1')
$path = Get-HerdrSessionCheckpointPath
if (!$path) { return }

try {
    $self = Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -ErrorAction Stop
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($self.ParentProcessId)" -ErrorAction Stop
    if ($parent.Name -notin @('herdr-core.exe','hc.exe') -or $parent.CommandLine -notmatch '(?:^|\s)hold(?:$|\s)' -or
        $self.CommandLine -notmatch '(?i)\s-NoExit\b') { return }
} catch { return }

$originalPrompt = $function:prompt
Set-Item Function:global:prompt -Value ({
    Remove-HerdrCodexCheckpoint $path $PID
    & $originalPrompt
}.GetNewClosure())

$saved = Read-HerdrCodexCheckpoint $path
if (!$saved -or $saved.shell -eq $PID -or $self.CommandLine -notmatch '__hc_prompt' -or
    $saved.terminal -ne $env:HC_TERMINAL_ID -or
    $saved.session -notmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -or
    ![IO.Path]::IsPathFullyQualified($saved.folder) -or !(Test-Path -LiteralPath $saved.folder -PathType Container)) { return }

for ($attempt = 0; $attempt -lt 12; $attempt++) {
    $current = Get-HerdrCheckpointTerminal
    if ($current.pid -eq $PID) { break }
    Start-Sleep -Milliseconds 125
}
if (!$current.keep -or $current.created_ms -ne $saved.created -or $current.pid -ne $PID) { return }
try {
    Remove-HerdrCodexCheckpoint $path $saved.shell
    Push-Location -LiteralPath $saved.folder
    try { & (Join-Path $PSScriptRoot 'resume-codex.ps1') -Session $saved.session }
    finally { Pop-Location }
} catch {
    Write-Warning "Could not reopen the Codex session. $($_.Exception.Message)"
}
