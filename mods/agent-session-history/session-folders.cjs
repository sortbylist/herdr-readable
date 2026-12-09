const { execFile } = require("node:child_process");
const { realpathSync, statSync } = require("node:fs");
const { isAbsolute, resolve, sep } = require("node:path");
const { promisify } = require("node:util");

const folders = new Map();
const folderKeys = new Map();
const execGit = promisify(execFile);

function availableFolder(folder) {
  if (typeof folder !== "string" || !isAbsolute(folder)) return false;
  if (!folders.has(folder)) {
    try {
      folders.set(folder, statSync(folder, { throwIfNoEntry: false })?.isDirectory() === true);
    } catch {
      folders.set(folder, false);
    }
  }
  return folders.get(folder);
}

function folderKey(folder) {
  if (typeof folder !== "string" || !isAbsolute(folder)) return null;
  if (!folderKeys.has(folder)) {
    let normalized = resolve(folder);
    try {
      normalized = realpathSync.native(normalized);
    } catch {}
    folderKeys.set(folder, process.platform === "win32" ? normalized.toLowerCase() : normalized);
  }
  return folderKeys.get(folder);
}

async function git(folder, args) {
  try {
    const { stdout } = await execGit("git", ["-C", folder, ...args], { windowsHide: true, timeout: 2500 });
    return stdout;
  } catch {
    return "";
  }
}

async function gitRepo(folder) {
  return folderKey((await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).replace(/\r?\n$/, ""));
}

async function sessionScopes(folder, entries, finished = () => false) {
  const cwd = folderKey(folder);
  if (!cwd) return { cwd: false, repo: false };
  const repo = availableFolder(folder) ? await gitRepo(folder) : null;
  const worktrees = repo ? (await git(folder, ["worktree", "list", "--porcelain", "-z"]))
    .split("\0").filter(line => line.startsWith("worktree ")).map(line => folderKey(line.slice(9))).filter(Boolean) : [];
  const candidates = new Map();
  for (const session of entries) {
    const key = folderKey(session.cwd);
    session.sameCwd = key === cwd;
    if (!repo || !key || !session.folderAvailable || session.sameCwd) continue;
    if (!worktrees.length || worktrees.some(root => key === root || key.startsWith(root.endsWith(sep) ? root : root + sep))) {
      candidates.set(key, session.cwd);
    }
  }
  const matches = new Set(repo ? [cwd] : []);
  const pending = [...candidates];
  for (let offset = 0; offset < pending.length && !finished(); offset += 6) {
    await Promise.all(pending.slice(offset, offset + 6).map(async ([key, path]) => {
      if (await gitRepo(path) === repo) matches.add(key);
    }));
  }
  for (const session of entries) session.sameRepo = matches.has(folderKey(session.cwd));
  return { cwd: true, repo: Boolean(repo) };
}

module.exports = { availableFolder, sessionScopes };
