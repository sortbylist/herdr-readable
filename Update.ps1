#requires -Version 7.0
param([switch]$EnableRecovery)

$ErrorActionPreference = 'Stop'
$worktree = git -C $PSScriptRoot status --porcelain
if ($LASTEXITCODE -ne 0) { throw 'Run git clone https://github.com/sortbylist/herdr-readable.git, then run Update.ps1 from that clone.' }
if ($worktree) { throw 'The clone has local changes. Commit or stash them before updating.' }

git -C $PSScriptRoot pull --ff-only
if ($LASTEXITCODE -ne 0) { throw 'Git could not fast-forward the clone. Herdr files were left alone.' }

& (Join-Path $PSScriptRoot 'Install.ps1') -EnableRecovery:$EnableRecovery
