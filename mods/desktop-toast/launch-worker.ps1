#requires -Version 5.1
param(
    [Parameter(Mandatory = $true)][string]$Worker,
    [Parameter(Mandatory = $true)][string]$AppHome,
    [Parameter(Mandatory = $true)][string]$DataDir
)

$ErrorActionPreference = 'Stop'
$pwsh = (Get-Command pwsh.exe -ErrorAction Stop).Source
$null = New-Item -ItemType Directory -Path $DataDir -Force
$stdout = Join-Path $DataDir 'worker.stdout.log'
$stderr = Join-Path $DataDir 'worker.stderr.log'
$arguments = @('-NoProfile', '-Sta', '-WindowStyle', 'Hidden', '-File', $Worker, '-AppHome', $AppHome, '-DataDir', $DataDir)
Start-Process -FilePath $pwsh -ArgumentList $arguments -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr
