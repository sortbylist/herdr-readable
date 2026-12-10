import { exec, window } from "herdr";

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
export const LIMIT = 1000, MAX_DIRS = 400, MAX_CANDIDATES = 60;

const scans = globalThis[Symbol.for("herdr.gitPanelStatus.v1")] ??= new Map();

function git(repo, args) {
  return exec("git", [...READ, ...args], { cwd: repo.root, on: repo.on });
}

// Shares one status run per worktree between copies and the Files panel's poll,
// and backs off when Git is slow.
async function scan(repo, { after, visiting, urgent, allowInactive }, cx, current) {
  const cacheKey = JSON.stringify([repo.on, repo.root]), now = Date.now();
  for (const [key, entry] of scans) {
    if (entry.pollAt <= now || (!entry.pollAt && entry.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let entry = scans.get(cacheKey);
    const pending = entry && !entry.pollAt && !entry.task.is_done();
    const reusable = entry?.status?.code === 0 && Date.now() < entry.pollAt
      && (entry.started >= after || (!urgent && Date.now() < entry.watchAt));
    if (!reusable && (!pending || (visiting && entry.started !== undefined && entry.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await git(repo, ["status", "--porcelain=v2", "--branch", "-z", "--no-renames",
            "--untracked-files=all", "--ignore-submodules=dirty"]);
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(cacheKey) === next) scans.delete(cacheKey);
        }
      });
      scans.set(cacheKey, next);
      entry = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    // A scan stranded by a mod reload never settles: replace it instead of waiting forever.
    for (let waited = 0; current() && !entry.pollAt && !entry.task.is_done() && waited < 8000; waited += 50) await cx.sleep(50);
    if (!current()) return null;
    if (!entry.pollAt) {
      if (!entry.task.is_done()) { scans.delete(cacheKey); continue; }
      continue; // The scanning copy closed or reloaded.
    }
    return entry;
  }
  return null;
}

export function parseStatus(text) {
  const files = [];
  let branch = null, head = null, upstream = null, ahead = 0, behind = 0;
  for (const raw of text.split("\0")) {
    if (!raw) continue;
    if (raw[0] === "#") {
      if (raw.startsWith("# branch.head ")) branch = raw.slice(14).trim();
      else if (raw.startsWith("# branch.oid ")) head = raw.slice(13).trim();
      else if (raw.startsWith("# branch.upstream ")) upstream = raw.slice(18).trim();
      else if (raw.startsWith("# branch.ab ")) {
        const ab = /\+(\d+) -(\d+)/.exec(raw);
        if (ab) { ahead = Number(ab[1]); behind = Number(ab[2]); }
      }
      continue;
    }
    if (raw[0] === "!") continue;
    if (raw[0] === "?") {
      files.push({ path: raw.slice(2), kind: "?", letter: "A", staged: false, unstaged: true, add: 0, del: 0 });
      continue;
    }
    if (raw[0] === "u") {
      const fields = raw.split(" "), xy = fields[1] ?? "UU";
      files.push({ path: fields.slice(10).join(" "), kind: "u", letter: "U",
        conflict: true, staged: true, unstaged: true, add: 0, del: 0 });
      continue;
    }
    if (raw[0] !== "1") continue; // --no-renames means no type 2 entries.
    const fields = raw.split(" "), xy = fields[1], sub = fields[2];
    const staged = xy[0] !== ".", unstaged = xy[1] !== ".";
    const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
    const letter = conflict ? "U" : xy.includes("D") ? "D" : xy.includes("A") ? "A" : xy.includes("T") ? "T" : "M";
    files.push({ path: fields.slice(8).join(" ").replace(/\/$/, ""), kind: "1", letter,
      conflict, sub: sub !== "N...", staged, unstaged, add: 0, del: 0 });
  }
  return { files, branch, head, upstream, ahead, behind };
}

async function numstat(repo, extra) {
  const result = await git(repo, ["diff", ...extra, "--numstat", "-z", "--no-renames"]).catch(() => null);
  const stats = {};
  if (result?.code !== 0) return stats;
  for (const entry of result.stdout.split("\0")) {
    const first = entry.indexOf("\t"), second = entry.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const add = entry.slice(0, first), del = entry.slice(first + 1, second), path = entry.slice(second + 1);
    stats[path] = { add: Number(add) || 0, del: Number(del) || 0, binary: add === "-" };
  }
  return stats;
}

export async function readRepo(repo, cx, current, request) {
  const entry = await scan(repo, request, cx, current);
  if (!entry) return null;
  const { status, started, pollAt, watchAt } = entry;
  if (entry.error) throw entry.error;
  if (!status || status.code !== 0) throw new Error(status?.stderr || "git status failed");
  const parsed = parseStatus(status.stdout), shown = parsed.files.slice(0, LIMIT);
  const tracked = parsed.files.some((file) => file.kind !== "?");
  const [staged, unstaged] = tracked
    ? await Promise.all([numstat(repo, ["--cached"]), numstat(repo, [])])
    : [{}, {}];
  for (const file of shown) {
    const s = staged[file.path] ?? { add: 0, del: 0 }, u = unstaged[file.path] ?? { add: 0, del: 0 };
    Object.assign(file, { addS: s.add, delS: s.del, addU: u.add, delU: u.del, add: s.add + u.add, del: s.del + u.del,
      binary: Boolean(s.binary || u.binary) });
  }
  return { branch: parsed.branch, head: parsed.head, upstream: parsed.upstream, ahead: parsed.ahead,
    behind: parsed.behind, hasHead: parsed.head !== "(initial)", files: shown,
    limited: parsed.files.length > LIMIT, at: started, pollAt, watchAt };
}

export async function revParse(path, on) {
  const result = await exec("git", ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--path-format=absolute"],
    { cwd: path, on }).catch(() => null);
  if (!result || result.code !== 0) return null;
  const [root, gitDir] = result.stdout.trim().split(/\r?\n/);
  return root && gitDir ? { root, gitDir } : null;
}

const identity = (path, on) => {
  const value = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return on || window()?.platform !== "windows" ? value : value.toLowerCase();
};

const WINDOWS_SCAN = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); & { param($root) "
  + "$skip = @('.git','node_modules','vendor','target','dist','build','.venv','venv','.next','.cache','obj'); "
  + "function Walk([string]$p,[int]$d) { if ($script:n -ge 400) { return } try { foreach ($e in [IO.Directory]::EnumerateDirectories($p)) { "
  + "$script:n++; $n = [IO.Path]::GetFileName($e); if ($skip -contains $n) { continue }; $link = $false; "
  + "try { $link = [IO.File]::GetAttributes($e).HasFlag([IO.FileAttributes]::ReparsePoint) } catch { $link = $true }; "
  + "$mark = [IO.Path]::Combine($e,'.git'); "
  + "if ([IO.File]::Exists($mark) -or [IO.Directory]::Exists($mark)) { [Console]::WriteLine(\"R|\" + $e) } "
  + "elseif ($d -eq 0 -and $link) { [Console]::WriteLine(\"L|\" + $e) }; "
  + "if (-not $link -and $d -lt 3) { Walk $e ($d + 1) } } } catch {} } $script:n = 0; Walk $root 0 } ";

async function listCandidates(root, on) {
  if (!on && window()?.platform === "windows") {
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const result = await exec("powershell", ["-NoProfile", "-Command", WINDOWS_SCAN + "'" + root.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (result.code !== 0) throw new Error(result.stderr || "Cannot scan this folder");
    return parseCandidates(result.stdout);
  }
  const script = 'find "$1" -mindepth 1 -maxdepth 3 -name .git \\( -type d -o -type f \\) -prune -print 2>/dev/null'
    + ' | head -' + MAX_DIRS + " | sed 's|/\\.git$||; s|^|R|'"
    + '; find "$1" -mindepth 1 -maxdepth 1 -type l -print 2>/dev/null | head -100 | sed \'s|^|L|\'';
  const result = await exec("sh", ["-c", script, "git-panel", root], { on });
  if (result.code !== 0) throw new Error(result.stderr || "Cannot scan this folder");
  return parseCandidates(result.stdout);
}

function parseCandidates(text) {
  const items = [];
  for (const line of text.split(/\r?\n/)) {
    const kind = line[0], path = line.slice(2).replace(/\/+$/, "");
    if ((kind === "R" || kind === "L") && path) items.push({ kind, path });
  }
  return items;
}

export async function discover({ cwd, on, extra = [] }) {
  const base = await revParse(cwd, on);
  const listed = await listCandidates((base?.root ?? cwd), on).catch(() => []);
  const candidates = [];
  if (base) candidates.push(base.root);
  for (const item of listed) candidates.push(item.path);
  for (const path of extra) candidates.push(path);
  const repos = [], missing = [], seen = new Set();
  for (const path of candidates.slice(0, MAX_CANDIDATES)) {
    const hit = await revParse(path, on);
    if (!hit) {
      if (extra.includes(path)) missing.push(path);
      continue;
    }
    const key = identity(hit.gitDir, on);
    if (seen.has(key)) continue;
    seen.add(key);
    repos.push({ key, root: hit.root, gitDir: hit.gitDir, on });
  }
  // A group header shows the folder name; two repos named "api" get their parent too.
  const counts = new Map();
  for (const repo of repos) counts.set(repo.root.split("/").pop(), (counts.get(repo.root.split("/").pop()) ?? 0) + 1);
  for (const repo of repos) {
    const parts = repo.root.split("/").filter(Boolean), name = parts.pop();
    repo.name = counts.get(name) > 1 && parts.length ? `${parts.pop()}/${name}` : name;
  }
  return { repos, missing, truncated: listed.length >= MAX_DIRS };
}

export function addableRoots(space) {
  const saved = JSON.parse(localStorage.getItem("git.roots") ?? "{}")[space] ?? [];
  return Array.isArray(saved) ? saved.filter((path) => typeof path === "string" && path) : [];
}

export function rememberRoot(space, path) {
  const all = JSON.parse(localStorage.getItem("git.roots") ?? "{}");
  const saved = new Set(Array.isArray(all[space]) ? all[space] : []);
  if (saved.has(path)) return false;
  saved.add(path);
  localStorage.setItem("git.roots", JSON.stringify({ ...all, [space]: [...saved] }));
  return true;
}

export function forgetRoot(space, path) {
  const all = JSON.parse(localStorage.getItem("git.roots") ?? "{}");
  const saved = (Array.isArray(all[space]) ? all[space] : []).filter((entry) => entry !== path);
  localStorage.setItem("git.roots", JSON.stringify({ ...all, [space]: saved }));
}

// Square quotes are doubled for PowerShell, like '.
export function quotePath(path) {
  return path.replace(/['‘’‚‛]/g, "$&$&");
}

export async function stage(repo, path) {
  return git(repo, ["--literal-pathspecs", "add", "-A", "--", path]);
}

export async function unstage(repo, path) {
  const result = await git(repo, ["reset", "-q", "--", path]);
  if (result.code === 0) return result;
  // No HEAD yet: drop the path from the index instead.
  if (!/ambiguous argument|unknown revision|needed a single revision|HEAD/.test(result.stderr)) return result;
  return git(repo, ["--literal-pathspecs", "rm", "--cached", "-q", "-r", "--", path]);
}

export async function stageAll(repo) {
  return git(repo, ["--literal-pathspecs", "add", "-A"]);
}

export async function unstageAll(repo) {
  const result = await git(repo, ["reset", "-q", "HEAD"]);
  if (result.code === 0) return result;
  if (!/ambiguous argument|unknown revision|needed a single revision|HEAD/.test(result.stderr)) return result;
  return git(repo, ["--literal-pathspecs", "rm", "--cached", "-q", "-r", "--", "."]);
}

export async function commit(repo, message) {
  return git(repo, ["commit", "-m", message]);
}

export async function diff(repo, path, mode) {
  return git(repo, ["diff", ...(mode === "staged" ? ["--cached"] : []),
    "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--", path]);
}

export async function show(repo, spec) {
  return git(repo, ["show", spec]);
}

export async function log(repo, ref, limit = 60) {
  const result = await git(repo, ["log", "--no-color", "--no-show-signature", `--max-count=${limit}`,
    "--format=%H%x00%h%x00%an%x00%ad%x00%s%x00%D", "--date=short", ...(ref ? [ref] : [])]);
  if (result.code !== 0) throw new Error(result.stderr || "git log failed");
  return result.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [hash, short, author, date, subject, refs] = line.split("\0");
    return { hash, short, author, date, subject, refs };
  });
}

export async function commitDetail(repo, hash) {
  const result = await git(repo, ["show", "-s", "--no-color", "--format=%an%x00%ae%x00%ad%x00%B", "--date=format:%Y-%m-%d %H:%M", hash]);
  if (result.code !== 0) throw new Error(result.stderr || "git show failed");
  const [author, email, date, body] = result.stdout.split("\0");
  return { author, email, date, body: (body ?? "").trim() };
}

export async function branchesContaining(repo, hash) {
  const result = await git(repo, ["for-each-ref", `--contains=${hash}`,
    "--format=%(refname)%00%(symref)%00%(HEAD)%00%(objectname:short)", "refs/heads", "refs/remotes"]);
  if (result.code !== 0) throw new Error(result.stderr || "git for-each-ref failed");
  const local = [], remote = new Map();
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [ref, symref, head] = line.split("\0");
    if (!ref || symref) continue; // origin/HEAD and other symbols point at a branch already listed.
    const parts = ref.split("/");
    if (parts[1] === "heads") local.push({ name: parts.slice(2).join("/"), current: head === "*" });
    else if (parts[1] === "remotes") {
      const remoteName = parts[2];
      if (!remote.has(remoteName)) remote.set(remoteName, []);
      remote.get(remoteName).push({ name: parts.slice(2).join("/") });
    }
  }
  return { local, remote: [...remote].map(([name, branches]) => ({ name, branches })) };
}

export async function tagsContaining(repo, hash) {
  const result = await git(repo, ["tag", "--contains", hash]);
  return result.code === 0 ? result.stdout.split(/\r?\n/).filter(Boolean) : [];
}
