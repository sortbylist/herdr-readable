param([Parameter(Mandatory)] [ValidatePattern('^t[0-9a-z]+$')] [string] $Terminal)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot 'checkpoint.ps1')
. (Join-Path $PSScriptRoot 'codex-locks.ps1')

$current = & hc.exe --json get $Terminal | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $current.address -ne $Terminal) { throw 'Could not verify the Herdr terminal.' }
$checkpoint = Read-HerdrSessionCheckpoint (Get-HerdrSessionCheckpointPath $Terminal)
$customCodexHome = if ($checkpoint.created -eq $current.created_ms -and $checkpoint.shell -eq $current.pid) { $checkpoint.codexHome }
$launcher = if ($customCodexHome) { Join-Path $PSScriptRoot 'launch-agent.ps1' }
$sessions = @(Find-HerdrCodexSession $current $customCodexHome | Sort-Object -Property lockCreated -Descending)
$result = switch ($sessions.Count) {
    0 { @{ state = 'unbound' } }
    1 {
        @{
            state = 'bound'
            session = $sessions[0].session
            cwd = $sessions[0].folder
            codexHome = $sessions[0].codexHome
            customCodexHome = [bool]$customCodexHome
            launcher = $launcher
        }
    }
    default {
        # 返回全部候选及锁创建时间（字符串形式避免 Int64 Ticks 在 JS 中丢失精度），由调用方分别决策归档与 Fork。
        @{
            state = 'ambiguous'
            candidates = @($sessions | ForEach-Object {
                @{
                    session = $_.session
                    cwd = $_.folder
                    codexHome = $_.codexHome
                    customCodexHome = [bool]$customCodexHome
                    launcher = $launcher
                    lockCreated = [string]$_.lockCreated
                }
            })
        }
    }
}
$result | ConvertTo-Json -Depth 4 -Compress
