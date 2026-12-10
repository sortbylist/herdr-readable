const { execFileSync } = require("node:child_process");
const { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } = require("node:fs");
const { dirname, isAbsolute, join } = require("node:path");

const coreName = process.env.HC_SESSION || "default";
if (!/^[a-z0-9_-]{1,64}$/i.test(coreName) || !process.env.LOCALAPPDATA) throw new Error("Invalid local Herdr instance");

const recovery = join(process.env.LOCALAPPDATA, "herdr-session-recovery");
const path = join(recovery, "previous-sessions", `${coreName}.json`);
const key = row => JSON.stringify([row.agent, row.session, row.codexHome?.toLowerCase() ?? ""]);
const script = join(recovery, "session-snapshot.ps1");
const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", script];
const scanCore = extra => JSON.parse(execFileSync("pwsh.exe", [...args, ...extra], {
  encoding: "utf8", timeout: 12000, windowsHide: true,
}));

if (process.argv[2] === "--rebuilt-shells") {
  console.log(JSON.stringify(scanCore(["-Runtime", process.argv[3], "-RebuiltShells", process.argv[4]])));
  return;
}

const spaces = new Map(JSON.parse(process.argv[2]).map(space => [space.id, space.tabs]));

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
const scan = scanCore(addresses ? ["-Previous", addresses] : []);
const latest = savedSnapshot();
const previous = latest.core === scan.core ? latest : {};
if (!scan.core || !scan.runtime || !scan.terminals || !Array.isArray(scan.live) ||
    !Array.isArray(scan.records)) throw new Error("Incomplete Herdr session scan");

function withTab(row) {
  const tab = spaces.get(row.space)?.find(tab => tab.id === row.tab);
  return tab ? { ...row, tabName: tab.name, tabIndex: tab.index } : row;
}

const records = scan.records.map(row => withTab({ ...row, observedRuntime: scan.runtime }));
const open = new Set(records.map(key));
const live = new Set(scan.live);
const replaced = (previous.open ?? []).flatMap(row => {
  const terminal = scan.terminals[row.terminal];
  if (!terminal || terminal.app) return [];
  const changed = row.identity ? row.identity !== terminal.identity
    : row.shell !== terminal.shell || previous.runtime !== scan.runtime;
  return changed ? [withTab({
    ...row, observedRuntime: row.observedRuntime ?? previous.runtime, space: terminal.space, tab: terminal.tab,
    replacement: terminal.identity,
  })] : [];
});
const pending = [...new Map([...(previous.pending ?? []), ...replaced].map(row => [key(row), row])).values()]
  .filter(row => spaces.has(row.space) && !open.has(key(row)) && exists(row.file))
  .map(row => {
    const terminal = scan.terminals[row.terminal];
    if (!terminal || terminal.app || terminal.space !== row.space || terminal.tab !== row.tab ||
        terminal.identity === row.identity || terminal.identity === row.replacement) return row;
    return withTab({ ...row, replacement: terminal.identity });
  });
const observed = new Set(records.map(row => row.terminal));
const retained = (previous.open ?? []).filter(row => !observed.has(row.terminal) && !scan.terminals[row.terminal] &&
  live.has(row.terminal) && spaces.get(row.space)?.some(tab => tab.id === row.tab) && exists(row.file))
  .map(row => ({ ...row, observedRuntime: row.observedRuntime ?? previous.runtime }));
const next = { core: scan.core, runtime: scan.runtime, open: [...records, ...retained], pending, scannedAt };
if (!previous.scannedAt || previous.scannedAt <= scannedAt) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(next));
  renameSync(temp, path);
}

function isRebuilt(row) {
  const terminal = scan.terminals[row.terminal];
  const original = row.identity?.split(":").at(-1);
  const restarted = row.observedRuntime ? row.observedRuntime !== scan.runtime : original && original < scan.runtime;
  return Boolean(restarted && row.replacement && row.replacement === terminal?.identity &&
    !terminal.app && terminal.space === row.space && terminal.tab === row.tab);
}

const rows = (previous.scannedAt > scannedAt ? previous.pending : pending).map(row => ({
  agent: row.agent, session: row.session, title: row.title, folder: row.folder, space: row.space, tab: row.tab,
  terminal: row.terminal, status: row.status, since: row.since, pinned: row.pinned, key: key(row),
  rebuilt: isRebuilt(row), tabName: row.tabName, tabIndex: row.tabIndex,
  folderAvailable: exists(row.folder, true),
  argv: row.agent === "codex"
    ? ["pwsh.exe", "-NoLogo", "-NoProfile", "-File", join(recovery, "resume-codex.ps1"), "-Session", row.session,
      ...(row.codexHome ? ["-CodexHome", row.codexHome] : [])]
    : row.agent === "pi"
      ? ["pi", "--session", row.session]
      : ["pwsh.exe", "-NoLogo", "-NoProfile", "-File", join(recovery, "launch-agent.ps1"), "-UserResume", "claude", "--resume", row.session],
}));
console.log(JSON.stringify({
  runtime: scan.runtime,
  pending: rows,
  open: scan.records.map(row => ({ key: key(row), terminal: row.terminal })),
}));
