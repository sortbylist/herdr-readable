const { execFileSync } = require("node:child_process");
const { existsSync, readFileSync, readdirSync } = require("node:fs");
const { homedir } = require("node:os");
const { dirname, join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { availableFolder, sessionScopes } = require("./session-folders.cjs");

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function commandArguments(argv) {
  const result = [];
  for (let index = 0; index < argv.length; index++) {
    const value = String(argv[index] ?? "");
    // 仅对 PowerShell -Command 的整段命令字符串做分词，避免破坏已分词 argv 中带空格的路径。
    if (/^-command$/i.test(value) && index + 1 < argv.length) {
      result.push(value);
      const command = String(argv[++index] ?? "");
      const parts = command.match(/'[^']*'|"[^"]*"|[^\s]+/g) ?? [command];
      for (const part of parts) {
        result.push(part.length > 1 && (
          (part.startsWith("'") && part.endsWith("'")) || (part.startsWith('"') && part.endsWith('"'))
        ) ? part.slice(1, -1) : part);
      }
      continue;
    }
    result.push(value);
  }
  return result;
}

function argument(argv, ...names) {
  const args = commandArguments(argv);
  for (let index = args.length - 1; index >= 0; index--) {
    const current = args[index];
    for (const name of names) {
      if (current === name) return args[index + 1] ?? null;
      if (name.startsWith("--") && current.startsWith(`${name}=`)) return current.slice(name.length + 1);
    }
  }
  return null;
}

function hasFlag(argv, name) {
  return commandArguments(argv).some(arg => arg === name || (name.startsWith("--") && arg.startsWith(`${name}=`)));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function normalizeFolder(folder) {
  if (typeof folder !== "string" || !folder) return "";
  return resolve(folder).replace(/[\\/]+$/, "").toLowerCase();
}

function claudeConfig() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

function claudeSessionFile(session) {
  const projects = join(claudeConfig(), "projects");
  if (!existsSync(projects)) return null;
  for (const entry of readdirSync(projects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(projects, entry.name, `${session}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

function checkpointClaudeSession(input) {
  if (!input.address || !input.created || !input.pid || !process.env.LOCALAPPDATA) return null;
  const file = join(process.env.LOCALAPPDATA, "herdr-session-recovery", "checkpoints",
    process.env.HC_SESSION || "default", `${input.address}.json`);
  try {
    const checkpoint = JSON.parse(readFileSync(file, "utf8"));
    if (checkpoint.agent === "claude" && checkpoint.created === input.created &&
        checkpoint.shell === input.pid && uuid.test(checkpoint.session ?? "")) return checkpoint.session;
  } catch {}
  return null;
}

// A session started from the tab bar's menu has no --resume and no checkpoint: the
// launcher that writes the checkpoint is not in the way of a normal launch any more.
// The Claude Code CLI still knows which session an interactive process runs, and the
// terminal's foreground process is that Claude Code.
function claudeAgentSession(address) {
  if (!address) return null;
  let pid;
  try {
    pid = JSON.parse(execFileSync("hc.exe", ["get", address, "--json"], {
      encoding: "utf8", windowsHide: true, timeout: 8000, stdio: ["ignore", "pipe", "ignore"],
    })).foreground?.pid;
  } catch {
    return null;
  }
  if (!pid) return null;
  try {
    const agents = JSON.parse(execFileSync("claude", ["agents", "--json"], {
      encoding: "utf8", windowsHide: true, timeout: 8000, stdio: ["ignore", "pipe", "ignore"],
    }));
    return Array.isArray(agents) ? agents.find(agent => agent.kind === "interactive" && agent.pid === pid) ?? null : null;
  } catch {
    return null;
  }
}

function claudeBinding(input) {
  const argv = input.argv ?? [];
  // 使用 --fork-session 启动时，命令行中的 --resume/-r 指向父会话而非当前子会话，必须以实时进程信息为准。
  const forked = hasFlag(argv, "--fork-session");
  const resumed = argument(argv, "--resume", "-r");
  const direct = forked
    ? null
    : resumed || argument(argv, "--session-id") || checkpointClaudeSession(input);
  const live = direct ? null : claudeAgentSession(input.address);
  const session = direct ?? live?.sessionId ?? null;
  if (forked && session && resumed && session.toLowerCase() === resumed.toLowerCase()) {
    return { state: "unbound" };
  }
  if (!uuid.test(session ?? "") || !claudeSessionFile(session)) return { state: "unbound" };
  return { state: "bound", session, cwd: live?.cwd ?? input.cwd };
}

function piBinding(input) {
  const argv = input.argv ?? [];
  if (input.address && process.env.LOCALAPPDATA) {
    const file = join(process.env.LOCALAPPDATA, "herdr-session-recovery", "checkpoints",
      process.env.HC_SESSION || "default", `${input.address}.json`);
    try {
      const checkpoint = JSON.parse(readFileSync(file, "utf8"));
      const folderMatches = !input.cwd || (checkpoint.folder &&
        normalizeFolder(checkpoint.folder) === normalizeFolder(input.cwd));
      if (checkpoint.agent === "pi" && checkpoint.terminal === input.address &&
          folderMatches && isProcessAlive(checkpoint.pid) &&
          typeof checkpoint.file === "string" && checkpoint.file.toLowerCase().endsWith(".jsonl") &&
          existsSync(checkpoint.file)) {
        return { state: "bound", session: checkpoint.file, cwd: checkpoint.folder || input.cwd };
      }
    } catch {}
  }
  // 使用 --fork 启动时，命令行参数指向父会话文件，未写入新会话检查点前不猜测。
  if (hasFlag(argv, "--fork")) return { state: "unbound" };
  const direct = argument(argv, "--session");
  if (direct && direct.toLowerCase().endsWith(".jsonl") && existsSync(direct)) {
    return { state: "bound", session: direct, cwd: input.cwd };
  }
  return { state: "unbound" };
}

async function claudeSessions() {
  const { listSessions } = await import("@anthropic-ai/claude-agent-sdk");
  return (await listSessions({ includeProgrammatic: false }))
    .map(session => ({
      id: session.sessionId,
      cwd: session.cwd,
      title: session.summary,
      createdAt: session.createdAt == null ? null : session.createdAt / 1000,
      updatedAt: session.lastModified / 1000,
      archived: session.archived === true,
    }));
}

async function piSessions(folder) {
  const paths = execFileSync("where.exe", ["$PATH:pi"], { encoding: "utf8", windowsHide: true, timeout: 2500 });
  const directories = new Set(paths.trim().split(/\r?\n/).map(dirname));
  for (const directory of directories) {
    let modules = join(directory, "node_modules");
    if (existsSync(join(directory, "pi-launcher.js"))) {
      const install = join(dirname(directory), "install");
      const versionFile = join(install, "current-version");
      if (!existsSync(versionFile)) continue;
      const version = readFileSync(versionFile, "utf8").trim();
      if (!/^[0-9A-Za-z._+-]+$/.test(version) || version === "." || version === "..") {
        throw new Error("Invalid managed Pi version");
      }
      modules = join(install, "releases", version, "node_modules");
    }
    for (const name of ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"]) {
      const manifest = join(modules, name, "package.json");
      if (!existsSync(manifest)) continue;
      const sessionManager = join(dirname(manifest), "dist/core/session-manager.js");
      const entry = existsSync(sessionManager) ? sessionManager : join(dirname(manifest), require(manifest).main);
      const { SessionManager } = await import(pathToFileURL(entry).href);
      const configured = process.env.PI_CODING_AGENT_SESSION_DIR;
      const sessionDir = configured && resolve(folder || process.cwd(), configured.replace(/^~(?=[\\/]|$)/, homedir()));
      return (await SessionManager.listAll(sessionDir || undefined)).map(session => ({
        id: session.id,
        path: session.path,
        cwd: session.cwd,
        title: session.name || session.firstMessage,
        createdAt: session.created.getTime() / 1000,
        updatedAt: session.modified.getTime() / 1000,
      }));
    }
  }
  throw new Error("Could not find the installed Pi npm package");
}

async function setArchived(agent, archived, session, target) {
  if (agent === "claude") {
    if (!uuid.test(session ?? "")) throw new Error("Invalid Claude Code session ID");
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    await (archived ? sdk.archiveSession : sdk.unarchiveSession)(session, target ? { dir: target } : undefined);
  } else {
    throw new Error("Unsupported session history agent");
  }
  console.log(JSON.stringify({ archived }));
}

async function main() {
  const [action = "list", ...args] = process.argv.slice(2);
  if (action === "terminal-session") {
    const [agent, payload] = args;
    const input = JSON.parse(payload);
    const result = agent === "claude" ? claudeBinding(input)
      : agent === "pi" ? piBinding(input)
      : null;
    if (!result) throw new Error("Unsupported session history agent");
    console.log(JSON.stringify(result));
    return;
  }
  if (action === "archive" || action === "unarchive") {
    const [agent, session, target] = args;
    await setArchived(agent, action === "archive", session, target);
    return;
  }
  const agent = action;
  const folder = args[0];
  if (agent !== "claude" && agent !== "pi") throw new Error("Unsupported session history agent");
  const sessions = agent === "claude" ? await claudeSessions() : await piSessions(folder);
  for (const session of sessions) {
    session.title = (session.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || "Untitled session";
    session.folderAvailable = availableFolder(session.cwd);
  }
  const scopes = await sessionScopes(folder, sessions);
  console.log(JSON.stringify({ sessions, scopes }));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
