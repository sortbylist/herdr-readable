const { execFile, spawn, spawnSync } = require("node:child_process");
const { createReadStream, realpathSync, statSync } = require("node:fs");
const { isAbsolute, join, resolve, sep } = require("node:path");
const { createInterface } = require("node:readline");
const { promisify } = require("node:util");

const [action = "list", target, ...args] = process.argv.slice(2);
const threadId = action === "list" ? undefined : target;
if (action === "terminal-session") {
  if (!/^t[0-9a-z]+$/.test(threadId ?? "") || !process.env.LOCALAPPDATA) {
    throw new Error("Expected a local Herdr terminal");
  }
  const script = join(process.env.LOCALAPPDATA, "herdr-session-recovery", "archive-session.ps1");
  const result = spawnSync("pwsh.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", script, "-Terminal", threadId], {
    windowsHide: true, stdio: ["ignore", "inherit", "inherit"], timeout: 8000,
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
if (action !== "list" && (!["archive", "unarchive"].includes(action) ||
  !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(threadId ?? ""))) {
  throw new Error("Invalid Codex session action or ID");
}

const server = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/c", "codex", "app-server", "--listen", "stdio://"], {
  windowsHide: true,
  stdio: ["pipe", "pipe", "ignore"],
  env: action === "archive" && args[0] && isAbsolute(args[0]) ? { ...process.env, CODEX_HOME: args[0] } : process.env,
});
const replies = createInterface({ input: server.stdout });
const timeout = setTimeout(() => fail("Codex history request timed out"), 25000);
let finished = false;
let archived = false;
const cursors = new Set();
const sessions = new Map();
const folders = new Map();
const folderKeys = new Map();
const execGit = promisify(execFile);

function recoveryLauncher() {
  if (!process.env.LOCALAPPDATA) return null;
  const launcher = join(process.env.LOCALAPPDATA, "herdr-session-recovery", "resume-codex.ps1");
  try {
    return statSync(launcher, { throwIfNoEntry: false })?.isFile() ? launcher : null;
  } catch {
    return null;
  }
}

function fail(message) {
  if (finished) return;
  finished = true;
  clearTimeout(timeout);
  console.error(message);
  process.exitCode = 1;
  server.stdin.destroy();
  server.kill();
}

function send(message) {
  server.stdin.write(`${JSON.stringify(message)}\n`);
}

function list(cursor) {
  send({ id: 2, method: "thread/list", params: {
    limit: 50, sortKey: "updated_at", modelProviders: [], currentAccountOnly: true, archived, cursor,
    sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
  } });
}

function firstLine(path) {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(path, { encoding: "utf8" });
    const lines = createInterface({ input: stream });
    lines.once("line", line => { lines.close(); stream.destroy(); resolve(line); });
    lines.once("close", () => resolve(""));
    lines.once("error", reject);
    stream.once("error", reject);
  });
}

async function userThread(thread) {
  if (thread.threadSource && thread.threadSource !== "user") return false;
  if (typeof thread.path !== "string") return true;
  try {
    const meta = JSON.parse(await firstLine(thread.path));
    return meta.payload?.thread_source == null || meta.payload.thread_source === "user";
  } catch {
    return true;
  }
}

function finish(output) {
  finished = true;
  clearTimeout(timeout);
  console.log(JSON.stringify(output));
  server.stdin.end();
}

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

async function sessionScopes(folder, entries) {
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
  for (let offset = 0; offset < pending.length && !finished; offset += 6) {
    await Promise.all(pending.slice(offset, offset + 6).map(async ([key, path]) => {
      if (await gitRepo(path) === repo) matches.add(key);
    }));
  }
  for (const session of entries) session.sameRepo = matches.has(folderKey(session.cwd));
  return { cwd: true, repo: Boolean(repo) };
}

server.on("error", error => fail(error.message));
server.on("exit", () => fail("Codex closed before returning its session history"));
server.stdin.on("error", error => fail(error.message));
replies.on("line", async line => {
  if (finished) return;
  try {
    const response = JSON.parse(line);
    if (response.id === 1 && response.result) {
      send({ method: "initialized" });
      if (action === "list") list(null);
      else send({ id: 3, method: `thread/${action}`, params: { threadId } });
    } else if (response.id === 2 && Array.isArray(response.result?.data)) {
      for (const thread of response.result.data) {
        if (typeof thread.id !== "string") continue;
        if (!(await userThread(thread))) continue;
        sessions.set(thread.id, {
          id: thread.id, cwd: thread.cwd,
          createdAt: thread.createdAt, updatedAt: thread.updatedAt,
          archived, folderAvailable: availableFolder(thread.cwd),
          title: (thread.name || thread.preview || "").replace(/\s+/g, " ").trim().slice(0, 120) || "Untitled session",
        });
      }
      const cursor = response.result.nextCursor;
      if (cursor != null) {
        if (typeof cursor !== "string" || cursors.has(cursor)) throw new Error("Invalid Codex history cursor");
        cursors.add(cursor);
        list(cursor);
      } else if (!archived) {
        archived = true;
        cursors.clear();
        list(null);
      } else {
        const entries = [...sessions.values()];
        const scopes = await sessionScopes(target, entries);
        if (!finished) finish({ launcher: recoveryLauncher(), sessions: entries, scopes });
      }
    } else if (response.id === 3 && response.result) {
      finish({ archived: action === "archive" });
    } else if (response.error && [1, 2, 3].includes(response.id)) {
      fail(response.error.message);
    }
  } catch (error) {
    fail(error.message);
  }
});

send({
  id: 1, method: "initialize",
  params: { clientInfo: { name: "herdr-session-history", version: "1.0.0" } },
});
