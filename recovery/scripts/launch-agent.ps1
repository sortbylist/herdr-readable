param(
    [Parameter(Mandatory, Position = 0)] [ValidateSet('codex','claude')] [string] $Agent,
    [string] $RecoveryCodexHome,
    [switch] $UserResume,
    [Parameter(ValueFromRemainingArguments)] [string[]] $AgentArgs
)

$ErrorActionPreference = 'Stop'
$options = @()
$checkpoint = $null
$previousCodexHome = $env:CODEX_HOME
if ($Agent -eq 'codex' -and $RecoveryCodexHome -and [IO.Path]::IsPathFullyQualified($RecoveryCodexHome)) {
    $env:CODEX_HOME = $RecoveryCodexHome
}

try {
    $commandLine = [Environment]::GetCommandLineArgs()
    $fileIndex = [array]::IndexOf($commandLine, '-File')
    if (!$UserResume -and $AgentArgs.Count -eq 2 -and $AgentArgs[0] -in @('resume', '--resume') -and
        $fileIndex -ge 0 -and $commandLine[$fileIndex + 1] -eq $PSCommandPath -and $env:HC_TERMINAL_ID) {
        & pwsh.exe -NoLogo
        return
    }
    $program = Get-Command $Agent -CommandType Application,ExternalScript -ErrorAction Stop | Select-Object -First 1
    if ($env:HC_TERMINAL_ID -and $env:OSC7577_TOKEN -match '^[0-9a-f]{32}$') {
        . (Join-Path $PSScriptRoot 'checkpoint.ps1')
        $checkpoint = Get-HerdrSessionCheckpointPath
        $terminal = Get-HerdrCheckpointTerminal
        if ($Agent -eq 'codex') {
            $options = @('--no-daemon')
        }
        $resume = if ($Agent -eq 'codex') { 'resume' } else { '--resume' }
        $session = $null
        if ($AgentArgs.Count -eq 2 -and $AgentArgs[0] -eq $resume -and
            $AgentArgs[1] -match '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') {
            $session = $AgentArgs[1]
        } elseif ($Agent -eq 'claude' -and !$AgentArgs.Count) {
            $session = [guid]::NewGuid().ToString()
            $options = @('--session-id', $session)
        }
        # 自定义 CODEX_HOME 时即使走 fork 也记录 codexHome 检查点，确保子会话后续可被识别（不写入父会话 ID）。
        if ($session -or ($Agent -eq 'codex' -and $RecoveryCodexHome -and [IO.Path]::IsPathFullyQualified($RecoveryCodexHome))) {
            Save-HerdrSessionCheckpoint $Agent ($session ?? '') (Get-Location).ProviderPath $PID
        }
    }

    & $program.Source @options @AgentArgs
    $exitCode = $LASTEXITCODE
} finally {
    if ($checkpoint -and $terminal.pid) { Remove-HerdrSessionCheckpoint $checkpoint $terminal.pid }
    $env:CODEX_HOME = $previousCodexHome
}
exit $exitCode
