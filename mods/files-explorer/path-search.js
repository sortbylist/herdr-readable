import { exec, settings, window } from "herdr";
import { execPS } from "./powershell.js";

export const RESULT_ROWS = 300;
export const MAX_DEPTH = 40;

// Git pathspecs and find -ipath use shell-style wildcards. Treat user input as text.
function pattern(query) {
  return `*${query.replace(/[*?\[]/g, c => `[${c}]`)}*`;
}

const windowsPaths = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$root = (Get-Location).ProviderPath.TrimEnd('\', '/')
$script:hits = 0
function List-Paths($folder, $depth) {
  try {
    foreach ($entry in [IO.DirectoryInfo]::new($folder).EnumerateFileSystemInfos()) {
      if ($script:hits -gt ${RESULT_ROWS}) { return }
      if ($entry.Name -eq '.git') { continue }
      $dir = $entry -is [IO.DirectoryInfo]
      $path = $entry.FullName.Substring($root.Length + 1).Replace('\', '/')
      if ($path.IndexOf($query, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        if ($dir) { [Console]::Write($path + '/') } else { [Console]::Write($path) }
        [Console]::Write([char]0)
        $script:hits++
        continue
      }
      if ($dir -and $depth -lt ${MAX_DEPTH} -and -not ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        List-Paths $entry.FullName ($depth + 1)
      }
    }
  } catch {
    if ($depth -eq 0) { throw }
    [Console]::Error.WriteLine($_.Exception.Message)
  }
}
List-Paths (Get-Location).ProviderPath 0
`;

async function filesystemPaths(cwd, on, query) {
  const windows = () => {
    const literal = query.replace(/['‘’‚‛]/g, "$&$&");
    return execPS(["-NoProfile", "-NonInteractive", "-Command", `$query = '${literal}'\n${windowsPaths}`], { cwd, on });
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windows();
  // Run find through sh: a remote Windows machine may have its own unrelated find.exe.
  const script = `find . -maxdepth ${MAX_DEPTH + 1} -name .git -prune -o ! -path . -ipath "\${1#pattern:}" \\( \\( -type d -o -type l -exec test -d {} \\; \\) -exec printf '%s/\\0' {} + -prune -o -print0 \\)`;
  try {
    return await exec("sh", ["-c", script, "files", `pattern:${pattern(query)}`], { cwd, on });
  } catch (error) {
    if (on && String(error).includes("cannot start sh: program not found")) return windows();
    throw error;
  }
}

export function pathHit(path, dir, query) {
  if (!path.toLowerCase().includes(query)) return null;
  // Git emits descendants for a directory hit. Count the directory once.
  for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
    const prefix = path.slice(0, end);
    if (prefix.toLowerCase().includes(query)) return [prefix, true];
  }
  return [path, dir];
}

export function pathTree(matches) {
  const root = new Map();
  for (const [path, dir] of matches) {
    const parts = path.split("/");
    let children = root, prefix = "";
    for (const [i, name] of parts.entries()) {
      prefix = prefix ? `${prefix}/${name}` : name;
      if (!children.has(name)) children.set(name, { path: prefix, name, dir: true, children: new Map() });
      const row = children.get(name);
      if (i === parts.length - 1) row.dir = dir || row.children.size > 0;
      children = row.children;
    }
  }
  return root;
}

export async function searchPaths(cwd, on, query) {
  // Git folds ASCII only. Let JS check cased non-ASCII letters in the returned paths.
  const gitPattern = pattern(query).replace(/[^\x00-\x7f]/gu, c => c.toUpperCase() === c.toLowerCase() ? c : "*");
  const git = await exec("git", ["ls-files", "-co", "--exclude-standard", "-z", "--deduplicate", "--", `:(icase)${gitPattern}`], { cwd, on }).catch(() => null);
  const fromGit = git?.code === 0;
  const result = fromGit ? git : await filesystemPaths(cwd, on, query);
  if (result.code !== 0 && !result.stdout) throw new Error(result.stderr || "Cannot search paths");

  const paths = new Map(), needle = query.toLowerCase();
  let start = 0;
  while (start < result.stdout.length && paths.size <= RESULT_ROWS) {
    const end = result.stdout.indexOf("\0", start);
    if (end < 0) break;
    let path = result.stdout.slice(start, end);
    start = end + 1;
    if (!fromGit && path.startsWith("./")) path = path.slice(2);
    const dir = path.endsWith("/");
    if (dir) path = path.slice(0, -1);
    const hit = pathHit(path, dir, needle);
    if (hit) paths.set(hit[0], hit[1] || paths.get(hit[0]) === true);
  }
  const more = paths.size > RESULT_ROWS;
  const partial = !more && (start < result.stdout.length || result.code !== 0 || Boolean(result.stderr));
  return { entries: [...paths].sort(([a], [b]) => a.localeCompare(b)).slice(0, RESULT_ROWS), more, partial };
}
