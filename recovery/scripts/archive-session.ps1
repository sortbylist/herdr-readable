param([Parameter(Mandatory)] [ValidatePattern('^t[0-9a-z]+$')] [string] $Terminal)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot 'checkpoint.ps1')
. (Join-Path $PSScriptRoot 'codex-locks.ps1')

$current = & hc.exe --json get $Terminal | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $current.address -ne $Terminal) { throw 'Could not verify the Herdr terminal.' }
$checkpoint = Read-HerdrSessionCheckpoint (Get-HerdrSessionCheckpointPath $Terminal)
$codexHome = if ($checkpoint.created -eq $current.created_ms -and $checkpoint.shell -eq $current.pid) { $checkpoint.codexHome }
$sessions = @(Find-HerdrCodexSession $current $codexHome)
$result = switch ($sessions.Count) {
    0 { @{ state = 'unbound' } }
    1 { @{ state = 'bound'; session = $sessions[0].session; codexHome = $sessions[0].codexHome } }
    default { @{ state = 'ambiguous' } }
}
$result | ConvertTo-Json -Compress
