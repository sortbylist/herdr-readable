const { execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { homedir } = require("node:os");
const { dirname, join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { availableFolder, sessionScopes } = require("./session-folders.cjs");

async function claudeSessions() {
  const { listSessions } = await import("@anthropic-ai/claude-agent-sdk");
  return (await listSessions({ includeProgrammatic: false }))
    .filter(session => !session.archived)
    .map(session => ({
      id: session.sessionId,
      cwd: session.cwd,
      title: session.summary,
      createdAt: session.createdAt == null ? null : session.createdAt / 1000,
      updatedAt: session.lastModified / 1000,
    }));
}

async function piSessions(folder) {
  const paths = execFileSync("where.exe", ["$PATH:pi"], { encoding: "utf8", windowsHide: true, timeout: 2500 });
  const directories = new Set(paths.trim().split(/\r?\n/).map(dirname));
  for (const directory of directories) {
    for (const name of ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"]) {
      const manifest = join(directory, "node_modules", name, "package.json");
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

async function main() {
  const [agent, folder] = process.argv.slice(2);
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
