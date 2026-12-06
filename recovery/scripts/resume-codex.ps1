param([string] $Session, [string] $CodexHome)

$resumeArgs = @('resume')
if ($Session) { $resumeArgs += $Session }
& (Join-Path $PSScriptRoot 'launch-agent.ps1') -Agent codex -RecoveryCodexHome $CodexHome -UserResume @resumeArgs
exit $LASTEXITCODE
