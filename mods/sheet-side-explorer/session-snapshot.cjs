const { execFileSync } = require("node:child_process");
const { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } = require("node:fs");
const { dirname, isAbsolute, join } = require("node:path");

const coreName = process.env.HC_SESSION || "default";
if (!/^[a-z0-9_-]{1,64}$/i.test(coreName) || !process.env.LOCALAPPDATA) throw new Error("Invalid local Herdr instance");

const recovery = join(process.env.LOCALAPPDATA, "herdr-session-recovery");
const path = join(recovery, "previous-sessions", `${coreName}.json`);
const key = row => JSON.stringify([row.agent, row.session, row.codexHome?.toLowerCase() ?? ""]);

function savedSnapshot() {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return {};
    throw error;
  }
}

function exists(path, isDirectory = false) {
  if (typeof path !== "string" || !isAbsolute(path)) return false;
  try {
    const entry = statSync(path, { throwIfNoEntry: false });
    return isDirectory ? entry?.isDirectory() : entry?.isFile();
  } catch {
    return false;
  }
}

const scannedAt = Date.now();
const saved = savedSnapshot();
const addresses = [...new Set([...(saved.open ?? []), ...(saved.pending ?? [])].map(row => row.terminal))].join(",");
const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", join(recovery, "session-snapshot.ps1")];
if (addresses) args.push("-Previous", addresses);
const scan = JSON.parse(execFileSync("pwsh.exe", args, { encoding: "utf8", timeout: 12000, windowsHide: true }));
const latest = savedSnapshot();
const previous = latest.core === scan.core ? latest : {};
if (!scan.core || !scan.runtime || !scan.terminals || !Array.isArray(scan.records)) throw new Error("Incomplete Herdr session scan");

const open = new Set(scan.records.map(key));
const replaced = (previous.open ?? []).filter(row => {
  const terminal = scan.terminals[row.terminal];
  if (!terminal || terminal.app) return false;
  return row.identity ? row.identity !== terminal.identity : row.shell !== terminal.shell ||
    previous.runtime !== scan.runtime;
});
const pending = [...new Map([...(previous.pending ?? []), ...replaced].map(row => [key(row), row])).values()]
  .filter(row => scan.terminals[row.terminal] && !scan.terminals[row.terminal].app && !open.has(key(row)) && exists(row.file))
  .map(row => ({ ...row, space: scan.terminals[row.terminal].space, tab: scan.terminals[row.terminal].tab }));
const next = { core: scan.core, runtime: scan.runtime, open: scan.records, pending, scannedAt };
if (!previous.scannedAt || previous.scannedAt <= scannedAt) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(next));
  renameSync(temp, path);
}

const rows = (previous.scannedAt > scannedAt ? previous.pending : pending).map(row => ({
  agent: row.agent, session: row.session, title: row.title, folder: row.folder, space: row.space, tab: row.tab,
  terminal: row.terminal, status: row.status, since: row.since, pinned: row.pinned, key: key(row),
  folderAvailable: exists(row.folder, true),
  argv: row.agent === "codex"
    ? ["pwsh.exe", "-NoLogo", "-NoProfile", "-File", join(recovery, "resume-codex.ps1"), "-Session", row.session,
      ...(row.codexHome ? ["-CodexHome", row.codexHome] : [])]
    : ["pwsh.exe", "-NoLogo", "-NoProfile", "-File", join(recovery, "launch-agent.ps1"), "-UserResume", "claude", "--resume", row.session],
}));
console.log(JSON.stringify({
  pending: rows,
  open: scan.records.map(row => ({ key: key(row), terminal: row.terminal })),
}));
