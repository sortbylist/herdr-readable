import { exec, settings, window } from "herdr";

const CACHE_MS = 300000;
const discoveries = new Map();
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
function Repo($path, $scope) {
  $marker = [IO.Path]::Combine($path, '.git')
  $gitDir = $marker
  if ([IO.File]::Exists($marker)) {
    $pointer = Get-Content -LiteralPath $marker -Encoding UTF8 -TotalCount 1
    if ($pointer -cnotmatch '^gitdir: (.+)$') { return $false }
    $gitDir = [IO.Path]::GetFullPath([IO.Path]::Combine($path, $Matches[1]))
  }
  $head = [IO.Path]::Combine($gitDir, 'HEAD')
  if (![IO.File]::Exists($head)) { return $false }
  $type = 'repo'
  if ([IO.File]::Exists([IO.Path]::Combine($gitDir, 'commondir'))) { $type = 'linked' }
  Emit $type $path $gitDir (Get-Content -LiteralPath $head -Encoding UTF8 -TotalCount 1) $scope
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
  $null = ContainingRepo $root 'explicit'
  $skip = @('.git','node_modules','vendor','target','dist','build','.venv','venv','.next','.cache','obj')
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue(@{ path = $root; depth = 0 })
  $visited = 0
  while ($queue.Count) {
    $entry = $queue.Dequeue()
    try {
      foreach ($child in [IO.Directory]::EnumerateDirectories($entry.path)) {
        if ($skip -contains [IO.Path]::GetFileName($child)) { continue }
        if (++$visited -gt 400) { Emit 'limited' ''; return }
        try {
          if ([IO.File]::GetAttributes($child).HasFlag([IO.FileAttributes]::ReparsePoint)) {
            if ($entry.depth -eq 0 -and (ContainingRepo (Physical $child) 'auto')) { Emit 'alias' $child }
            continue
          }
          $null = Repo $child 'auto'
          if ($entry.depth -lt 2) { $queue.Enqueue(@{ path = $child; depth = $entry.depth + 1 }) }
        } catch {}
      }
    } catch {}
  }
}
`;

const unixScan = String.raw`
export CDPATH=
physical() { (cd -P "$1" 2>/dev/null && printf '%s/.' "$PWD"); }
emit() { printf '%s\0%s\0%s\0%s\0%s\0' "$1" "$2" "$3" "$4" "$5"; }
repo() {
  marker_dir="@{1%/}/.git"
  if [ -f "$marker_dir" ]; then
    IFS= read -r pointer <"$marker_dir" || [ -n "$pointer" ] || return 1
    case "$pointer" in 'gitdir: '*) pointer="@{pointer#gitdir: }";; *) return 1;; esac
    case "$pointer" in /*) marker_dir="$pointer";; *) marker_dir="@{1%/}/$pointer";; esac
    marker_dir=$(physical "$marker_dir") || return 1
    marker_dir="@{marker_dir%/.}"
  fi
  [ -f "$marker_dir/HEAD" ] || return 1
  IFS= read -r head <"$marker_dir/HEAD" || return 1
  type=repo
  [ ! -f "$marker_dir/commondir" ] || type=linked
  emit "$type" "$1" "$marker_dir" "$head" "$2"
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
containing "$root" explicit || :
set -- "$root"
visited=0
for depth in 1 2 3; do
  remaining=$#
  while [ "$remaining" -gt 0 ]; do
    parent=$1
    shift
    remaining=$((remaining - 1))
    for child in "@{parent%/}"/* "@{parent%/}"/.[!.]* "@{parent%/}"/..?*; do
      case "@{child##*/}" in .git|node_modules|vendor|target|dist|build|.venv|venv|.next|.cache|obj) continue;; esac
      [ -d "$child" ] || continue
      visited=$((visited + 1))
      if [ "$visited" -gt 400 ]; then emit limited '' '' '' ''; exit; fi
      if [ -L "$child" ]; then
        if [ "$depth" -eq 1 ]; then
          candidate=$(physical "$child") && containing "@{candidate%/.}" auto && emit alias "$child" '' '' ''
        fi
        continue
      fi
      repo "$child" auto || :
      [ "$depth" -eq 3 ] || set -- "$@" "$child"
    done
  done
done
`.replaceAll("@{", "$" + "{");

function parseDiscovery(stdout, on, windows) {
  const entries = new Map(), missing = [], aliases = [];
  let truncated = false;
  const fields = stdout.split("\0");
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const [type, path, gitPath, head, scope] = fields.slice(i, i + 5);
    if (type === "limited") truncated = true;
    if (type === "missing") missing.push(path);
    if (type === "alias") aliases.push(windows ? path.replace(/\\/g, "/") : path);
    if (type !== "repo" && type !== "linked") continue;
    const root = windows ? path.replace(/\\/g, "/") : path;
    const gitDir = windows ? gitPath.replace(/\\/g, "/") : gitPath;
    const key = windows ? gitDir.toLowerCase() : gitDir;
    if (!entries.has(key)) entries.set(key, {
      key, root, gitDir, on, linked: type === "linked", explicit: scope === "explicit",
      branch: head.startsWith("ref: refs/heads/") ? head.slice(16) : "(detached)",
    });
  }
  const repos = [...entries.values()];
  const names = repos.map(repo => repo.root.split("/").at(-1));
  for (const [i, repo] of repos.entries()) {
    repo.name = names.indexOf(names[i]) === names.lastIndexOf(names[i]) ? names[i] : repo.root.split("/").slice(-2).join("/");
  }
  return { repos, missing, aliases, truncated };
}

export async function discover({ cwd, on, extra, force }) {
  const key = JSON.stringify([on, cwd, extra]);
  const cached = discoveries.get(key);
  if (!force && cached?.until > Date.now()) return cached.found;
  const windows = nativeWindows(on);
  const quote = path => "'" + path.replace(/['‘’‚‛]/g, "$&$&") + "'";
  const command = windows ? "powershell" : "sh";
  const args = windows
    ? ["-NoProfile", "-NonInteractive", "-Command", windowsScan.trimEnd() + ` ${quote(cwd)} @(${extra.map(quote).join(",")})`]
    : ["-c", unixScan, "git-panel", cwd, ...extra];
  const result = await exec(command, args, { on, timeout: 20000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || "Cannot scan this folder");
  const found = parseDiscovery(result.stdout, on, windows);
  for (const [other, entry] of discoveries) if (entry.until <= Date.now()) discoveries.delete(other);
  discoveries.set(key, { found, until: Date.now() + CACHE_MS });
  return found;
}
