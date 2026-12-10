// Pi puts only the folder in its terminal title, so an Agents card reads the
// session's own title: its name, else the first thing the person asked.
const { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, readSync, statSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");

const expand = path => path.replace(/^~(?=[\\/]|$)/, homedir());
const sessions = process.env.PI_CODING_AGENT_SESSION_DIR
  ? expand(process.env.PI_CODING_AGENT_SESSION_DIR)
  : join(expand(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")), "sessions");
// The Pi extension herdr-recovery.ts records which session file a terminal runs.
const checkpoints = process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, "herdr-session-recovery", "checkpoints", process.env.HC_SESSION || "default")
  : "";
// A first question is a few dozen KiB into the file; its last lines hold a later name.
const HEAD = 256 * 1024;
const TAIL = 8 * 1024;
const LIMIT = 100;

function entries(file, start, length) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const at = start < 0 ? Math.max(0, size + start) : start;
    const buffer = Buffer.alloc(Math.min(length, size - at));
    readSync(fd, buffer, 0, buffer.length, at);
    return buffer.toString("utf8").split("\n").flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } finally {
    closeSync(fd);
  }
}

const nameOf = entry => entry.type === "session_info" && typeof entry.name === "string"
  ? entry.name.trim() || undefined : undefined;

const textOf = message => typeof message.content === "string" ? message.content
  : (message.content ?? []).filter(part => part.type === "text").map(part => part.text).join(" ");

// A message another agent sends through hc carries its note wrapper.
const unwrap = value => value.replace(/^<hc\b[^>]*>([\s\S]*)<\/hc>$/, "$1");

function title(file) {
  let name;
  let asked;
  for (const entry of entries(file, 0, HEAD)) {
    name = nameOf(entry) ?? name;
    if (!asked && entry.type === "message" && entry.message?.role === "user") asked = textOf(entry.message);
  }
  for (const entry of entries(file, -TAIL, TAIL)) name = nameOf(entry) ?? name;
  return unwrap(name || asked || "").replace(/\s+/g, " ").trim().slice(0, LIMIT) || null;
}

const requests = JSON.parse(process.argv[2] ?? "[]")
  .filter(({ terminal, folder } = {}) => typeof terminal === "string" && typeof folder === "string");
const repeated = new Set();
const seen = new Set();
for (const { folder } of requests) {
  const key = folder.toLowerCase();
  if (seen.has(key)) repeated.add(key);
  seen.add(key);
}

// A checkpoint outlives its terminal, so only trust one written by the running Pi.
function sessionFile(terminal, folder) {
  try {
    const saved = JSON.parse(readFileSync(join(checkpoints, `${terminal}.json`), "utf8"));
    const alive = saved?.pid && process.kill(saved.pid, 0);
    if (saved?.agent === "pi" && alive && saved.folder?.toLowerCase() === folder.toLowerCase() &&
        saved.file?.toLowerCase().endsWith(".jsonl") && existsSync(saved.file)) return saved.file;
  } catch {}
  // Unrecorded sessions of one folder cannot be told apart, so leave those cards as they are.
  if (repeated.has(folder.toLowerCase())) return null;
  try {
    const dir = join(sessions, `--${folder.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    const newest = readdirSync(dir).filter(name => name.endsWith(".jsonl"))
      .map(name => ({ name, at: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)[0];
    return newest && join(dir, newest.name);
  } catch {
    return null;
  }
}

const titles = {};
for (const { terminal, folder } of requests) {
  const file = sessionFile(terminal, folder);
  const value = file && title(file);
  if (value) titles[terminal] = value;
}
console.log(JSON.stringify(titles));
