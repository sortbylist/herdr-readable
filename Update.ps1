#requires -Version 7.0
param([switch]$EnableRecovery)

$ErrorActionPreference = 'Stop'
$null = git -C $PSScriptRoot rev-parse --is-inside-work-tree 2>$null
if ($LASTEXITCODE -ne 0) { throw 'Run git clone https://github.com/sortbylist/herdr-readable.git, then run Update.ps1 from that clone.' }

git -C $PSScriptRoot fetch --quiet origin
if ($LASTEXITCODE -ne 0) { throw 'Cannot reach the remote branch. The clone and the installed Herdr files were left alone.' }

$upstream = (git -C $PSScriptRoot rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>$null)
if ($LASTEXITCODE -ne 0) { $upstream = (git -C $PSScriptRoot rev-parse --abbrev-ref origin/HEAD 2>$null) }
if ($LASTEXITCODE -ne 0 -or -not $upstream) { throw 'This clone follows no upstream branch. Clone it again, then run Install.ps1.' }
$upstream = $upstream.Trim()

# The remote is the source of truth: edits and commits made in this clone are dropped,
# so the update never stops on a conflict.
$null = git -C $PSScriptRoot reset --hard $upstream 2>&1
$null = git -C $PSScriptRoot clean -fdq 2>&1

& (Join-Path $PSScriptRoot 'Install.ps1') -EnableRecovery:$EnableRecovery
