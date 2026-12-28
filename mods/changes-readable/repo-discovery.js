import { exec, settings, window } from "herdr";
import { powerShellError } from "./powershell.js";

const CACHE_MS = 300000, SCAN_LIMIT = 2000; // Folders visited per discovery; repositories are two levels at most.
// Exact directory names for automatic discovery only. Explicit roots and Git metadata bypass this list.
const DOT_DIRECTORY_ALLOWLIST = [];
const SKIP_DIRECTORIES = ["node_modules", "vendor", "target", "dist", "build", "venv", "obj"];
const quoteSh = value => "'" + value.replaceAll("'", "'\\''") + "'";
const quotePS = value => "'" + value.replace(/['‘’‚‛]/g, "$&$&") + "'";
const discoveries = new Map();
// A remote machine is scanned with sh first; Windows hosts without it fall back to PowerShell 7.
const remoteShells = new Map();
export const nativeWindows = on => !on && window()?.platform === "windows" && !settings()?.wsl;

const windowsScan = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Emit($type, $path, $gitDir = '', $head = '', $scope = '') {
  [Console]::Write(($type + [char]0 + $path + [char]0 + $gitDir + [char]0 + $head + [char]0 + $scope + [char]0))
}
function Physical($path, $hops = 0) {
  if ($hops -ge 40) { throw 'Too many directory links' }
  $path = [IO.Path]::GetFullPath($path)
  $parent = [IO.Directory]::GetParent($path)
  if ($parent) { $path = [IO.Path]::Combine((Physical $parent.FullName ($hops + 1)), [IO.Path]::GetFileName($path)) }
  $entry = Get-Item -LiteralPath $path -Force
  if ($entry.LinkType -in @('Junction', 'SymbolicLink')) {
    $target = ([string]@($entry.Target)[0]) -replace '^\\\?\?\\UNC\\', '\\' -replace '^\\\?\?\\', ''
    if (![IO.Path]::IsPathRooted($target)) { $target = [IO.Path]::Combine($parent.FullName, $target) }
    return Physical $target ($hops + 1)
  }
  if (!$entry.PSIsContainer) { throw 'Expected a directory' }
  return $entry.FullName
}
function Pointer($path) {
  $marker = [IO.Path]::Combine($path, '.git')
  if ([IO.Directory]::Exists($marker)) { return $marker }
  if (![IO.File]::Exists($marker)) { return $null }
  $pointer = Get-Content -LiteralPath $marker -Encoding UTF8 -TotalCount 1
  if ($pointer -cnotmatch '^gitdir: (.+)$') { return $null }
  return [IO.Path]::GetFullPath([IO.Path]::Combine($path, $Matches[1]))
}
function Head($gitDir) {
  $file = [IO.Path]::Combine($gitDir, 'HEAD')
  if (![IO.File]::Exists($file)) { return $null }
  return Get-Content -LiteralPath $file -Encoding UTF8 -TotalCount 1
}
function Modules($path, $owner) {
  $manifest = [IO.Path]::Combine($path, '.gitmodules')
  if (![IO.File]::Exists($manifest) -or (Get-Item -LiteralPath $manifest -Force).LinkType) { return }
  foreach ($line in (& git config --no-includes --file $manifest --get-regexp '^submodule\..*\.path$')) {
    if ($line -notmatch '^submodule\..*\.path (.+)$') { continue }
    $relative = $Matches[1]
    if ([IO.Path]::IsPathRooted($relative) -or ($relative -split '[\\/]') -contains '..') { continue }
    $child = [IO.Path]::GetFullPath([IO.Path]::Combine($path, $relative))
    try {
      if ((Physical $child) -ne $child) { continue }
      $dir = Pointer $child
      if ($dir -and ($value = Head $dir)) { Emit 'submodule' $child $dir $value $owner }
    } catch {}
  }
}
function Worktrees($gitDir) {
  $common = $gitDir
  $file = [IO.Path]::Combine($gitDir, 'commondir')
  if ([IO.File]::Exists($file)) {
    $common = [IO.Path]::GetFullPath([IO.Path]::Combine($gitDir, [IO.File]::ReadAllText($file).TrimEnd([char]13,[char]10)))
  }
  $registry = [IO.Path]::Combine($common, 'worktrees')
  if (![IO.Directory]::Exists($registry)) { return }
  foreach ($meta in [IO.Directory]::EnumerateDirectories($registry)) {
    try {
      if ($meta -eq $gitDir) { continue }
      $value = [IO.File]::ReadAllText([IO.Path]::Combine($meta, 'gitdir')).TrimEnd([char]13,[char]10)
      $marker = [IO.Path]::GetFullPath([IO.Path]::Combine($meta, $value))
      if (![IO.File]::Exists($marker)) { continue }
      $checkout = Physical ([IO.Path]::GetDirectoryName($marker))
      if ((Pointer $checkout) -ne $meta) { continue }
      $value = Head $meta
      if ($value) { Emit 'linked' $checkout $meta $value 'worktree'; Modules $checkout $meta }
    } catch {}
  }
}
function Repo($path, $scope) {
  $gitDir = Pointer $path
  if (!$gitDir) { return $false }
  $head = Head $gitDir
  if ($head -eq $null) { return $false }
  $type = 'repo'
  if ([IO.File]::Exists([IO.Path]::Combine($gitDir, 'commondir'))) { $type = 'linked' }
  Emit $type $path $gitDir $head $scope
  Modules $path $gitDir
  Worktrees $gitDir
  return $true
}
function ContainingRepo($path, $scope) {
  while ($path) {
    if (Repo $path $scope) { return $true }
    $parent = [IO.Directory]::GetParent($path)
    $path = if ($parent) { $parent.FullName }
  }
  return $false
}
& {
  param($start, $extra)
  foreach ($path in $extra) {
    try { if (ContainingRepo (Physical $path) 'explicit') { continue } } catch {}
    Emit 'missing' $path
  }
  $root = Physical $start
  $inside = ContainingRepo $root 'explicit'
  $skip = @(${SKIP_DIRECTORIES.map(quotePS).join(",")})
  $dotAllow = @(${DOT_DIRECTORY_ALLOWLIST.map(quotePS).join(",")})
  $queue = New-Object System.Collections.Queue
  if (!$inside) { $queue.Enqueue(@{ path = $root; depth = 0 }) }
  $visited = 0
  while ($queue.Count) {
    $entry = $queue.Dequeue()
    try {
      foreach ($child in [IO.Directory]::EnumerateDirectories($entry.path)) {
        $name = [IO.Path]::GetFileName($child)
        if ($name -eq '.git' -or $skip -contains $name -or ($name.StartsWith('.') -and $dotAllow -notcontains $name)) { continue }
        if (++$visited -gt ${SCAN_LIMIT}) { Emit 'limited' ''; return }
        try {
          if ([IO.File]::GetAttributes($child).HasFlag([IO.FileAttributes]::ReparsePoint)) {
            if ($entry.depth -eq 0 -and (ContainingRepo (Physical $child) 'auto')) { Emit 'alias' $child }
            continue
          }
          # A repository's own tree is not searched; its worktrees and submodules come from metadata.
          if (Repo $child 'auto') { continue }
          if ($entry.depth -lt 1) { $queue.Enqueue(@{ path = $child; depth = $entry.depth + 1 }) }
        } catch {}
      }
    } catch {}
  }
}
`;

const unixMetadata = String.raw`
export CDPATH=
physical() { (cd -P "$1" 2>/dev/null && printf '%s/.' "$PWD"); }
emit() { printf '%s\0%s\0%s\0%s\0%s\0' "$1" "$2" "$3" "$4" "$5"; }
pointer() {
  if [ -d "$1/.git" ]; then printf '%s' "$1/.git"; return 0; fi
  [ -f "$1/.git" ] || return 1
  IFS= read -r line <"$1/.git" || [ -n "$line" ] || return 1
  case "$line" in 'gitdir: '*) line="@{line#gitdir: }";; *) return 1;; esac
  case "$line" in /*) printf '%s' "$line";; *) printf '%s/%s' "$1" "$line";; esac
}
head() { [ -f "$1/HEAD" ] && IFS= read -r line <"$1/HEAD" && printf '%s' "$line"; }
`.replaceAll("@{", "$" + "{");

// Git decodes quoting in .gitmodules; xargs keeps each key/newline/value record intact.
const unixModules = unixMetadata + String.raw`
parent=$1; owner=$2; shift 2
for record do
  rel="@{record#*'
'}"
  case "/$rel/" in *'//'*|*'/../'*|*'/./'*) continue;; esac
  path="$parent/$rel"
  resolved=$(physical "$path") || continue
  [ "@{resolved%/.}" = "$path" ] || continue
  dir=$(pointer "$path") && dir=$(physical "$dir") || continue
  dir="@{dir%/.}"
  value=$(head "$dir") && emit submodule "$path" "$dir" "$value" "$owner"
done
`.replaceAll("@{", "$" + "{");

const unixScan = unixMetadata + String.raw`
moduleReader=$1; shift
modules() {
  [ -f "$1/.gitmodules" ] && [ ! -L "$1/.gitmodules" ] || return 0
  git config --no-includes --file "$1/.gitmodules" -z --get-regexp '^submodule\..*\.path$' |
    xargs -0 sh -c "$moduleReader" git-panel "$1" "$2"
}
worktrees() (
  common=$1
  if [ -f "$1/commondir" ]; then
    IFS= read -r common <"$1/commondir" || return
    case "$common" in /*) ;; *) common="$1/$common";; esac
  fi
  common=$(physical "$common") || return
  for meta in "@{common%/.}/worktrees"/*; do
    [ -f "$meta/gitdir" ] || continue
    IFS= read -r marker <"$meta/gitdir" || continue
    case "$marker" in /*) ;; *) marker="$meta/$marker";; esac
    [ -f "$marker" ] || continue
    checkout=$(physical "@{marker%/*}") || continue
    checkout="@{checkout%/.}"
    back=$(pointer "$checkout") && back=$(physical "$back") || continue
    [ "@{back%/.}" = "$meta" ] && [ "$meta" != "$1" ] || continue
    value=$(head "$meta") || continue
    emit linked "$checkout" "$meta" "$value" worktree
    modules "$checkout" "$meta"
  done
)
repo() {
  [ -d "$1/.git" ] || [ -f "$1/.git" ] || return 1
  gitDir=$(pointer "$1") && gitDir=$(physical "$gitDir") || return 1
  gitDir="@{gitDir%/.}"
  value=$(head "$gitDir") || return 1
  type=repo
  [ ! -f "$gitDir/commondir" ] || type=linked
  emit "$type" "$1" "$gitDir" "$value" "$2"
  modules "$1" "$gitDir"
  worktrees "$gitDir"
  return 0
}
containing() {
  path=$1
  while :; do
    repo "$path" "$2" && return 0
    [ "$path" != / ] || return 1
    path="@{path%/*}"
    path="@{path:-/}"
  done
}
root=$(physical "$1") || exit 1
root="@{root%/.}"
shift
for extra do
  candidate=$(physical "$extra") && containing "@{candidate%/.}" explicit || emit missing "$extra" '' '' ''
done
if containing "$root" explicit; then inside=1; else inside=0; fi
if [ "$inside" -eq 1 ]; then set --; else set -- "$root"; fi
visited=0
depth=0
while [ "$#" -gt 0 ] && [ "$depth" -lt 2 ]; do
  remaining=$#
  while [ "$remaining" -gt 0 ]; do
    parent=$1
    shift
    remaining=$((remaining - 1))
    for child in "@{parent%/}"/* ${DOT_DIRECTORY_ALLOWLIST.map(name => '"@{parent%/}"/' + quoteSh(name)).join(" ")}; do
      case "@{child##*/}" in .git|${SKIP_DIRECTORIES.map(quoteSh).join("|")}) continue;; esac
      [ -d "$child" ] || continue
      visited=$((visited + 1))
      if [ "$visited" -gt ${SCAN_LIMIT} ]; then emit limited '' '' '' ''; exit; fi
      if [ -L "$child" ]; then
        if [ "$depth" -eq 0 ]; then
          candidate=$(physical "$child") && containing "@{candidate%/.}" auto && emit alias "$child" '' '' ''
        fi
        continue
      fi
      repo "$child" auto || { [ "$depth" -lt 1 ] && set -- "$@" "$child"; }
    done
  done
  depth=$((depth + 1))
done
`.replaceAll("@{", "$" + "{");

const branch = head => head.startsWith("ref: refs/heads/") ? head.slice(16) : "(detached)";
const normalize = (path, windows) => windows ? path.replace(/\\/g, "/") : path;
const keyOf = (gitDir, windows) => windows ? gitDir.toLowerCase() : gitDir;

function parseDiscovery(stdout, on, windows) {
  const entries = new Map(), missing = [], aliases = [];
  let truncated = false;
  const fields = stdout.split("\0");
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const [type, path, gitPath, head, scope] = fields.slice(i, i + 5);
    if (type === "limited") truncated = true;
    if (type === "missing") missing.push(path);
    if (type === "alias") aliases.push(normalize(path, windows));
    if (!["repo", "linked", "submodule"].includes(type)) continue;
    const root = normalize(path, windows), gitDir = normalize(gitPath, windows);
    const key = keyOf(gitDir, windows);
    const existing = entries.get(key);
    if (existing && type !== "submodule") {
      if (scope === "explicit") existing.explicit = true;
      continue;
    }
    entries.set(key, { key, root, gitDir, on, kind: type === "repo" ? "main" : type,
      parent: type === "submodule" ? keyOf(normalize(scope, windows), windows) : undefined, explicit: existing?.explicit || scope === "explicit", branch: branch(head) });
  }
  return { repos: [...entries.values()], missing, aliases, truncated };
}

function linkParents(repos) {
  const mains = repos.filter((repo) => repo.kind === "main");
  for (const repo of repos) {
    if (repo.kind === "main") continue;
    repo.parent ??= mains.find((main) => repo.gitDir.startsWith(`${main.gitDir}/`))?.key
      ?? mains.find((main) => repo.root.startsWith(`${main.root}/`))?.key;
    if (repo.kind === "submodule" && !repo.relative && repo.parent) {
      const parent = repos.find(entry => entry.key === repo.parent);
      if (parent) repo.relative = repo.root.slice(parent.root.length + 1);
    }
  }
}

function nameRepos(repos) {
  const mains = repos.filter((repo) => repo.kind === "main");
  const base = (repo) => repo.root.split("/").at(-1) || repo.root;
  const counts = new Map();
  for (const repo of mains) counts.set(base(repo), (counts.get(base(repo)) ?? 0) + 1);
  for (const repo of mains) {
    repo.name = counts.get(base(repo)) > 1 ? repo.root.split("/").slice(-2).join("/") : base(repo);
  }
  // A main repository keeps its name; a worktree that would repeat one carries its parent folder.
  const taken = new Set(mains.map((repo) => repo.name));
  for (const repo of repos) {
    if (repo.kind !== "linked") continue;
    const short = base(repo), parent = repo.root.split("/").at(-2);
    let candidate = taken.has(short) && parent ? `${parent}/${short}` : short;
    let depth = 3;
    while (taken.has(candidate) && depth < 8) { candidate = repo.root.split("/").slice(-depth).join("/"); depth++; }
    repo.name = candidate;
    taken.add(candidate);
  }
  for (const repo of repos) if (repo.kind === "submodule") repo.name = repo.relative ?? base(repo);
}

export async function discover({ cwd, on, extra, force }) {
  const key = JSON.stringify([on, cwd, extra]);
  const cached = discoveries.get(key);
  if (!force && cached?.until > Date.now()) return cached.found;
  const local = !on, windows = nativeWindows(on);
  const run = async (shell) => {
    const args = shell === "pwsh.exe"
      ? ["-NoProfile", "-NonInteractive", "-Command", windowsScan.trimEnd() + ` ${quotePS(cwd)} @(${extra.map(quotePS).join(",")})`]
      : ["-c", unixScan, "git-panel", unixModules, cwd, ...extra];
    return exec(shell, args, { on, timeout: 20000 }).catch(error => ({ code: -1, stdout: "", stderr: powerShellError(error) }));
  };
  let result, shell = windows ? "pwsh.exe" : "sh", failure = "";
  if (local) {
    result = await run(shell);
  } else {
    const known = remoteShells.get(on), order = known ? [known, known === "sh" ? "pwsh.exe" : "sh"] : ["sh", "pwsh.exe"];
    for (const candidate of order) {
      result = await run(candidate);
      if (result.code === 0) { shell = candidate; remoteShells.set(on, candidate); break; }
      failure = result.stderr.trim();
    }
  }
  if (result.code !== 0) throw new Error(failure || result.stderr.trim() || "Cannot scan this folder");
  const winPaths = windows || shell === "pwsh.exe";
  const found = parseDiscovery(result.stdout, on, winPaths);
  linkParents(found.repos);
  nameRepos(found.repos);
  for (const [other, entry] of discoveries) if (entry.until <= Date.now()) discoveries.delete(other);
  discoveries.set(key, { found, until: Date.now() + CACHE_MS });
  return found;
}
