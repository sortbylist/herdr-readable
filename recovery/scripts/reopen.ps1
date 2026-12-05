if (!$args.Count) { throw 'Usage: herdr-reopen <program> [arguments ...]' }

$program = [string]$args[0]
$arguments = @($args | Select-Object -Skip 1 | ForEach-Object { [string]$_ })
$frame = $null
if ($env:HC_TERMINAL_ID -and $env:OSC7577_TOKEN) {
    $workingFolder = (Get-Location).ProviderPath
    $shell = (Get-Process -Id $PID).Path
    . (Join-Path $PSScriptRoot 'frame.ps1')
    $restoreCommand = @($shell, '-NoLogo', '-NoExit', '-File', $PSCommandPath, $program) + $arguments
    $frame = New-HerdrResumeFrame -Owner $PID -Command $restoreCommand -Folder $workingFolder
    if (!$frame) { throw 'The command is too long or contains an argument Herdr cannot save' }
    [Console]::Write($frame)
    [Console]::Out.Flush()
}
try {
    & $program @arguments
} finally {
    if ($frame) {
        [Console]::Write((New-HerdrResumeFrame -Owner $PID))
        [Console]::Out.Flush()
    }
}
