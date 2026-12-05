param(
    [Parameter(Mandatory)] [ValidateSet('codex','claude')] [string] $Agent,
    [int] $Owner,
    [string] $Session,
    [string] $Folder
)

$ErrorActionPreference = 'Stop'
if (!$env:HC_TERMINAL_ID -or $env:OSC7577_TOKEN -notmatch '^[0-9a-f]{32}$') { return }

if (!$Owner) {
    if ($Agent -eq 'claude' -and $env:CLAUDE_AGENT_SDK_VERSION) { return }
    $payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($payload.hook_event_name -ne 'SessionStart' -or !$payload.transcript_path) { return }
    $Session = $payload.session_id
    $Folder = $payload.cwd

    $ancestor = Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
    $ownerProcess = $null
    for ($step = 0; $step -lt 14 -and $ancestor.ParentProcessId; $step++) {
        $ancestor = Get-CimInstance Win32_Process -Filter "ProcessId=$($ancestor.ParentProcessId)"
        if (!$ancestor -or $ancestor.Name -eq 'herdr-core.exe') { return }
        if ($ancestor.Name -ieq "$Agent.exe" -or ($Agent -eq 'claude' -and
            $ancestor.Name -eq 'node.exe' -and $ancestor.CommandLine -match '[\\/]claude-code[\\/]cli\.js')) {
            if ($ancestor.CommandLine -match '(?i)\s(?:--remote(?:\s|=)|--managed-daemon\b|exec(?:\s|$))') { return }
            if (!$ownerProcess) { $ownerProcess = $ancestor }
            elseif ($Agent -eq 'claude' -or $ancestor.CommandLine -notmatch '\sapp-server(?:\s|$)') { return }
        }
        if ($ownerProcess -and $ancestor.Name -in @('pwsh.exe','powershell.exe','cmd.exe')) { break }
    }
    if (!$ownerProcess) { return }
    $Owner = $ownerProcess.ProcessId
}

if ($Session -notmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -or
    ![IO.Path]::IsPathFullyQualified($Folder)) { return }

$command = if ($Agent -eq 'codex') {
    $shell = (Get-Command pwsh.exe -ErrorAction Stop).Source
    $launcher = Join-Path $PSScriptRoot 'resume-codex.ps1'
    @($shell, '-NoLogo', '-NoProfile', '-File', $launcher, '-Session', $Session)
}
else { @('claude','--resume',$Session) }
. (Join-Path $PSScriptRoot 'frame.ps1')
$sequence = New-HerdrResumeFrame -Owner $Owner -Command $command -Folder $Folder
if (!$sequence) { return }
$encoded = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($sequence))
& (Join-Path $PSScriptRoot 'console.ps1') -Owner $Owner -Frame $encoded
if ($Agent -eq 'codex') {
    . (Join-Path $PSScriptRoot 'checkpoint.ps1')
    Save-HerdrCodexCheckpoint $Session $Folder
}
