#requires -Version 7.0
param([switch]$EnableRecovery)

$ErrorActionPreference = 'Stop'
$null = git -C $PSScriptRoot rev-parse --is-inside-work-tree 2>$null
if ($LASTEXITCODE -ne 0) { throw 'Run git clone https://github.com/sortbylist/herdr-readable.git, then run Update.ps1 from that clone.' }
$branch = (git -C $PSScriptRoot rev-parse --abbrev-ref HEAD).Trim()
$remote = (git -C $PSScriptRoot rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>$null)
if ($LASTEXITCODE -ne 0 -or -not $remote) { throw "This clone follows no upstream branch. Set one first: git branch --set-upstream-to=origin/$branch" }
$remote = $remote.Trim()

# Local edits are kept through the pull: autostash sets the worktree aside, the
# rebase replays this clone's commits, then the edits come back. Note the stash
# the pull leaves behind, so an older stash is never mistaken for this one.
$stashBefore = (git -C $PSScriptRoot stash list --max-count=1 --format='%H' 2>$null)
git -C $PSScriptRoot pull --rebase --autostash
$pulled = $LASTEXITCODE -eq 0
# A conflicting autostash leaves unmerged files while pull still exits 0.
$unmerged = @(git -C $PSScriptRoot diff --name-only --diff-filter=U 2>$null)
$stashAfter = (git -C $PSScriptRoot stash list --max-count=1 --format='%H' 2>$null)
$ourStash = [bool]$stashAfter -and $stashAfter -ne $stashBefore

if (-not $pulled -or $unmerged.Count -gt 0) {
    if (-not $pulled) {
        $null = git -C $PSScriptRoot rebase --abort 2>$null
        git -C $PSScriptRoot fetch --quiet origin
        if ($LASTEXITCODE -ne 0) {
            $null = git -C $PSScriptRoot reset --hard 2>$null
            throw 'Cannot reach the remote branch. The clone and the installed Herdr files were left alone.'
        }
    }
    # Drop the conflicted result and install the newest commit; the edits wait in the stash.
    $null = git -C $PSScriptRoot reset --hard 2>$null
    if (-not $pulled) { $null = git -C $PSScriptRoot reset --hard $remote 2>$null }
}

& (Join-Path $PSScriptRoot 'Install.ps1') -EnableRecovery:$EnableRecovery

if ($ourStash) {
    git -C $PSScriptRoot stash pop
    if ($LASTEXITCODE -eq 0) {
        Write-Warning 'The update conflicted with your local edits. It was installed, and your edits are back in the clone.'
    } else {
        $null = git -C $PSScriptRoot reset --hard 2>$null
        Write-Warning 'The update conflicted with your local edits. Only the newest commit was applied; your edits are kept in git stash — bring them back with git stash pop when you want them.'
    }
}
if (-not $pulled) {
    Write-Warning "Local commits could not be replayed onto $remote. Only the newest commit was applied; the old ones are still in git reflog."
}
