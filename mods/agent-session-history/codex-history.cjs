const { spawn, spawnSync } = require("node:child_process");
const { createReadStream, statSync } = require("node:fs");
const { isAbsolute, join } = require("node:path");
const { createInterface } = require("node:readline");
const { availableFolder, sessionScopes } = require("./session-folders.cjs");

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
let indexed = action === "list" && args[0] === "--indexed";
const cursors = new Set();
const sessions = new Map();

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
    limit: 100, sortKey: "updated_at", modelProviders: [], currentAccountOnly: true, archived, cursor,
    useStateDbOnly: indexed,
    sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
  } });
}

function scanHistory() {
  indexed = false;
  archived = false;
  cursors.clear();
  sessions.clear();
  list(null);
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
      } else if (indexed && !sessions.size) {
        scanHistory();
      } else {
        const entries = [...sessions.values()];
        const scopes = await sessionScopes(target, entries, () => finished);
        if (!finished) finish({ launcher: recoveryLauncher(), sessions: entries, scopes });
      }
    } else if (response.id === 3 && response.result) {
      finish({ archived: action === "archive" });
    } else if (response.id === 2 && indexed && response.error?.code === -32603) {
      scanHistory();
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
