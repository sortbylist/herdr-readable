import { exec } from "herdr";

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const LIMIT = 1000;
const FAST = { timeout: 20000 }, WRITE = { timeout: 120000 };
const git = (repo, args) => exec("git", [...READ, ...args], { cwd: repo.root, on: repo.on, ...FAST });
const writing = (repo, args) => exec("git", [...READ, ...args], { cwd: repo.root, on: repo.on, ...WRITE });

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
      // An untracked folder is a nested repository Git will not walk into; the trailing
      // slash is the only sign, and it must not become an empty file name in the tree.
      const raw_path = raw.slice(2), dir = raw_path.endsWith("/");
      files.push({ path: dir ? raw_path.replace(/\/+$/, "") : raw_path, kind: "?", dir,
        letter: "A", staged: false, unstaged: true, add: 0, del: 0 });
      continue;
    }
    if (raw[0] === "u") {
      const fields = raw.split(" ");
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

export async function readRepo(repo, nestedRoots, windows) {
  const result = await git(repo, ["status", "--porcelain=v2", "--branch", "-z", "--no-renames",
    "--untracked-files=all", "--ignore-submodules=dirty"]);
  if (result.code !== 0) throw new Error(result.stderr.trim() || "git status failed");
  const parsed = parseStatus(result.stdout);
  const files = parsed.files.filter(file => !(file.dir && nestedRoots.has(windows ? file.path.toLowerCase() : file.path)));
  return { ...parsed, files: files.slice(0, LIMIT), total: files.length,
    staged: files.filter(file => file.staged && !file.conflict).length,
    hasHead: parsed.head !== "(initial)", limited: files.length > LIMIT };
}

export async function revParse(path, on) {
  const result = await exec("git", ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--path-format=absolute"],
    { cwd: path, on, ...FAST }).catch(() => null);
  if (!result || result.code !== 0) return null;
  const [root, gitDir] = result.stdout.trim().split(/\r?\n/);
  return root && gitDir ? { root, gitDir } : null;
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

export async function stage(repo, path) {
  return writing(repo, ["--literal-pathspecs", "add", "-A", "--", path]);
}

export async function unstage(repo, path) {
  const result = await writing(repo, ["--literal-pathspecs", "reset", "-q", "--", path]);
  if (result.code === 0) return result;
  // No HEAD yet: drop the path from the index instead.
  if (!/ambiguous argument|unknown revision|needed a single revision|HEAD/.test(result.stderr)) return result;
  return writing(repo, ["--literal-pathspecs", "rm", "--cached", "-q", "-r", "--", path]);
}

export async function stageAll(repo, paths) {
  if (paths.reduce((length, path) => length + 2 * path.length + 3, 0) > 24000) {
    throw new Error("Too many paths to stage together. Stage individual files or use the terminal.");
  }
  return writing(repo, ["--literal-pathspecs", "add", "-A", "--", ...paths]);
}

export async function unstageAll(repo) {
  const result = await writing(repo, ["reset", "-q", "HEAD"]);
  if (result.code === 0) return result;
  if (!/ambiguous argument|unknown revision|needed a single revision|HEAD/.test(result.stderr)) return result;
  return writing(repo, ["--literal-pathspecs", "rm", "--cached", "-q", "-r", "--", "."]);
}

export async function commit(repo, message) {
  return writing(repo, ["commit", "-m", message]);
}

// The whole change since the last commit: HEAD against the working tree (IDEA's Local Changes view).
export async function diff(repo, path, { hasHead, staged }) {
  const flags = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--", path];
  const result = await git(repo, ["--literal-pathspecs", "diff", ...(hasHead ? ["HEAD"] : []), ...flags]);
  // Without a HEAD there is nothing to compare the index against, and an empty working-tree diff
  // means the index matches the file, so the staged content keeps both sides equal.
  if (hasHead || result.code !== 0 || result.stdout.trim() || !staged) return result;
  return git(repo, ["--literal-pathspecs", "diff", "--cached", ...flags]);
}

// What HEAD points at now, re-read right before a commit.
export async function head(repo) {
  const [ref, oid] = await Promise.all([
    git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => null),
    git(repo, ["rev-parse", "HEAD"]).catch(() => null),
  ]);
  return ref?.code === 0 && oid?.code === 0 ? { branch: ref.stdout.trim(), head: oid.stdout.trim() } : null;
}

// Whether the branch or HEAD moved since the panel's snapshot, so a commit must wait for a refresh.
export function revisionChanged(snapshot, fresh) {
  if (!snapshot || !fresh) return false;
  const detached = (name) => name === "HEAD" || name === "(detached)";
  return snapshot.head !== fresh.head
    || (detached(snapshot.branch) ? !detached(fresh.branch) : snapshot.branch !== fresh.branch);
}

export async function show(repo, spec) {
  return git(repo, ["show", spec]);
}

// A commit hash, short or full (SHA-1 or SHA-256): git resolves it as a revision.
const HASH = /^[0-9a-f]{4,64}$/i;

const LOG_FORMAT = "--format=%H%x1f%h%x1f%an%x1f%ad%x1f%cd%x1f%ct%x1f%s%x1f%P%x1f%D%x1f%B";

// -z separates commits with NUL, so a multi-line body cannot be mistaken for a record.
function readLog(stdout) {
  return stdout.split("\0").filter(Boolean).map((record) => {
    const [hash, short, author, authorDate, commitDate, commitTime, subject, parents, refs, body] = record.split("\x1f");
    return { hash, short, author, authorDate, commitDate, commitTime: Number(commitTime) || 0, subject, refs,
      parents: parents ? parents.split(" ").filter(Boolean) : [], body: (body ?? "").replace(/\n$/, "") };
  });
}

// Two searches in one list, newest first: a commit both searches found is one.
function mergeLogs(first, second, limit, pinned = []) {
  const seen = new Set(), merged = [];
  for (const commit of [...pinned, ...first, ...second]) {
    if (seen.has(commit.hash)) continue;
    seen.add(commit.hash);
    merged.push(commit);
  }
  merged.sort((a, b) => (b.commitTime - a.commitTime) || b.commitDate.localeCompare(a.commitDate));
  const page = merged.slice(0, limit);
  for (const commit of pinned) {
    if (!page.some(entry => entry.hash === commit.hash)) {
      if (page.length >= limit) page.pop();
      page.push(commit);
    }
  }
  return page;
}

// One page of a repository's log. `grep` searches the message and the author; a hash is
// also looked up as the revision it names and merged with text matches so hex-like words
// (e.g. "cafe", "dead") still find messages and authors. `all` searches every ref.
export async function log(repo, ref, { limit = 60, skip = 0, grep = null, all = false } = {}) {
  const base = ["log", "--no-color", "--no-show-signature", "-z"];
  const format = [LOG_FORMAT, "--date=format:%Y-%m-%d %H:%M"];
  const search = (extra) => [...base, `--max-count=${limit}`, "--fixed-strings", "--regexp-ignore-case",
    ...extra, ...(all ? ["--all"] : []), ...format];
  if (grep) {
    // The message and the author are two searches: git reads a --grep and an --author as
    // "both must match", and one word should find either.
    const queries = [
      git(repo, search([`--grep=${grep}`])),
      git(repo, search([`--author=${grep}`])),
    ];
    if (HASH.test(grep)) queries.push(git(repo, [...base, "--max-count=1", ...format, grep]).catch(() => null));
    const [messages, authors, exact] = await Promise.all(queries);
    const failure = [messages, authors].find(result => result.code !== 0);
    if (failure) throw new Error(failure.stderr || "git log failed");
    const byHash = exact?.code === 0 && exact.stdout.trim() ? readLog(exact.stdout) : [];
    return mergeLogs(readLog(messages.stdout), readLog(authors.stdout), limit, byHash);
  }
  const args = [...base, `--max-count=${limit}`];
  if (skip) args.push(`--skip=${skip}`);
  if (all) args.push("--all");
  args.push(...format, ...(ref && !all ? [ref] : []));
  const result = await git(repo, args);
  if (result.code !== 0) throw new Error(result.stderr || "git log failed");
  return readLog(result.stdout);
}

// diff-tree --root uses the empty tree in the repository’s object format.
function compareCommit(repo, commit, options, paths = []) {
  const parent = commit.parents?.[0];
  const command = parent ? ["diff"] : ["diff-tree", "--root", "-r", "--no-commit-id"];
  const revisions = parent ? [parent, commit.hash] : [commit.hash];
  return git(repo, ["--literal-pathspecs", ...command, "--no-relative", "--find-renames",
    "--no-color", "--no-ext-diff", "--no-textconv", ...options, ...revisions, "--", ...paths]);
}

export async function commitFiles(repo, commit) {
  const result = await compareCommit(repo, commit, ["--name-status", "-z"]);
  if (result.code !== 0) throw new Error(result.stderr || "git diff failed");
  const fields = result.stdout.split("\0"), files = [];
  for (let index = 0; fields[index];) {
    const letter = fields[index++][0];
    const paired = letter === "R" || letter === "C";
    const previous = paired ? fields[index++] : null;
    const path = fields[index++];
    if (!path || (paired && !previous)) throw new Error("Incomplete Git file list");
    files.push({ path, letter, previous });
  }
  return files;
}

export async function commitFileDiff(repo, commit, path, previous) {
  return compareCommit(repo, commit, ["--patch", "--line-prefix=", "--output-indicator-new=+",
    "--output-indicator-old=-", "--output-indicator-context= "], previous ? [previous, path] : [path]);
}

export async function branchesContaining(repo, hash) {
  const result = await git(repo, ["for-each-ref", `--contains=${hash}`,
    "--format=%(refname)%00%(symref)%00%(HEAD)", "refs/heads", "refs/remotes", "refs/tags"]);
  if (result.code !== 0) throw new Error(result.stderr || "git for-each-ref failed");
  const local = [], remote = new Map(), tags = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [ref, symref, head] = line.split("\0");
    if (!ref || symref) continue; // origin/HEAD and other symbols point at a branch already listed.
    const parts = ref.split("/");
    if (parts[1] === "heads") local.push({ name: parts.slice(2).join("/"), ref, current: head === "*" });
    else if (parts[1] === "tags") tags.push(parts.slice(2).join("/"));
    else if (parts[1] === "remotes") {
      const remoteName = parts[2];
      if (!remote.has(remoteName)) remote.set(remoteName, []);
      remote.get(remoteName).push({ name: parts.slice(2).join("/"), ref });
    }
  }
  return { local, remote: [...remote].map(([name, branches]) => ({ name, branches })), tags };
}
