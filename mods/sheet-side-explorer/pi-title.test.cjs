// Checks pi-title.cjs against a temporary Herdr checkpoint folder and session folder.
const assert = require("node:assert");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const { join } = require("node:path");

const base = join(os.tmpdir(), "pi-title-test");
fs.rmSync(base, { recursive: true, force: true });
const checkpoints = join(base, "herdr-session-recovery", "checkpoints", "default");
const sessions = join(base, "sessions");
fs.mkdirSync(checkpoints, { recursive: true });
fs.mkdirSync(sessions, { recursive: true });

const session = (dir, name, lines) => {
  const folder = join(sessions, dir);
  fs.mkdirSync(folder, { recursive: true });
  const file = join(folder, `${name}.jsonl`);
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
  return file;
};
const asked = text => [
  { type: "session", id: "a", cwd: "D:\\proj" },
  { type: "message", message: { role: "system", content: "preamble" } },
  { type: "message", message: { role: "user", content: [{ type: "text", text }] } },
];
const unnamed = session("--D--proj--", "1", asked("first question"));
const named = session("--D--proj--", "2", [...asked("first question"), { type: "session_info", name: "  Chosen name  " }]);
const noted = session("--D--proj--", "3", asked("<hc from=\"t7\">review the diff</hc>"));
const lone = session("--D--lone--", "1", asked("only session"));
const busy = [session("--D--busy--", "1", asked("older session")), session("--D--busy--", "2", asked("newer session"))];
fs.utimesSync(busy[1], new Date(), new Date(Date.now() + 1000));

const sleep = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { stdio: "ignore" });
const write = (terminal, folder, extra) => fs.writeFileSync(join(checkpoints, `${terminal}.json`),
  JSON.stringify({ terminal, agent: "pi", folder, file: unnamed, ...extra }));
write("alive", "D:\\proj", { pid: sleep.pid });
write("renamed", "D:\\proj", { pid: sleep.pid, file: named });
write("noted", "D:\\proj", { pid: sleep.pid, file: noted });
write("dead", "D:\\proj", { pid: 999999 });
write("elsewhere", "C:\\other", { pid: sleep.pid });
write("missing", "D:\\proj", { pid: sleep.pid, file: join(base, "gone.jsonl") });
write("codex", "D:\\proj", { pid: sleep.pid, agent: "codex" });

const requests = [
  ...["alive", "renamed", "noted", "dead", "elsewhere", "missing", "codex", "absent"].map(terminal => ({ terminal, folder: "D:\\proj" })),
  // No checkpoint: the newest session of a folder with one Pi session stands in.
  { terminal: "lone", folder: "D:\\lone" },
  { terminal: "busyA", folder: "D:\\busy" },
  { terminal: "busyB", folder: "D:\\busy" },
];
let titles;
try {
  titles = JSON.parse(execFileSync(process.execPath, [join(__dirname, "pi-title.cjs"), JSON.stringify(requests)], {
    encoding: "utf8",
    env: { ...process.env, LOCALAPPDATA: base, HC_SESSION: "default", PI_CODING_AGENT_SESSION_DIR: sessions },
  }));
} finally {
  sleep.kill();
  fs.rmSync(base, { recursive: true, force: true });
}
assert.deepStrictEqual(titles, {
  alive: "first question",
  renamed: "Chosen name",
  noted: "review the diff",
  lone: "only session",
});
console.log("pi-title ok");
