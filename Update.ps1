#requires -Version 7.0
param([switch]$EnableRecovery)

$ErrorActionPreference = 'Stop'
$null = git -C $PSScriptRoot rev-parse --is-inside-work-tree 2>$null
if ($LASTEXITCODE -ne 0) { throw 'Run git clone https://github.com/sortbylist/herdr-readable.git, then run Update.ps1 from that clone.' }

# Local edits and commits are kept: autostash sets the worktree aside, the rebase
# replays this clone's commits on the remote, and the stash is applied back after.
git -C $PSScriptRoot pull --rebase --autostash
$failed = $LASTEXITCODE -ne 0
# A conflicting autostash leaves unmerged files while pull still exits 0.
$unmerged = @(git -C $PSScriptRoot diff --name-only --diff-filter=U 2>$null)
if ($failed -or $unmerged.Count -gt 0) {
    $detail = if ($unmerged.Count) { "Conflicted files: $($unmerged -join ', '). " } else { '' }
    throw "${detail}Resolve it in the clone (git status; finish with git rebase --continue or git rebase --abort; git stash list if the autostash is still there), then run Update.ps1 again. The installed Herdr files were left alone."
}

& (Join-Path $PSScriptRoot 'Install.ps1') -EnableRecovery:$EnableRecovery
