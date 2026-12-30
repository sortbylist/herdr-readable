// The session a terminal runs is found from its argv, from a checkpoint, or from the
// session the Claude Code CLI reports for the terminal's foreground process. None of
// them may claim a session that is not there.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const script = join(__dirname, "local-history.cjs");
const lookup = payload => {
  const result = spawnSync(process.execPath, [script, "terminal-session", "claude", JSON.stringify(payload)], {
    encoding: "utf8", timeout: 30000, windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

// A terminal that ran Claude Code without --resume or --session-id, and without a
// checkpoint: nothing may be claimed for it.
assert.deepEqual(lookup({
  argv: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-NoExit", "-Command", "& 'claude'"],
  cwd: "D:\\somewhere", address: "tZZZ", created: 1, pid: 1,
}), { state: "unbound" });

// A --resume with a session id that has no transcript is not a session either.
assert.deepEqual(lookup({
  argv: ["pwsh.exe", "-NoLogo", "-NoProfile", "-File", "launch-agent.ps1", "-UserResume", "claude",
    "--resume", "00000000-0000-4000-8000-000000000000"],
  cwd: "D:\\somewhere", address: "tZZZ", created: 1, pid: 1,
}), { state: "unbound" });

// Missing address must safely return unbound without failing.
assert.deepEqual(lookup({
  argv: ["pwsh.exe", "-Command", "claude"],
  cwd: "D:\\somewhere",
}), { state: "unbound" });

console.log("local-history: a terminal with no session to claim is left unbound");

if (process.platform === "win32") {
  const root = mkdtempSync(join(__dirname, ".herdr-pi-"));
  try {
    const bin = join(root, "bin");
    const install = join(root, "install");
    const pkg = join(install, "releases", "1.12.0", "node_modules", "@earendil-works", "pi-coding-agent");
    mkdirSync(bin);
    mkdirSync(join(pkg, "dist", "core"), { recursive: true });
    writeFileSync(join(bin, "pi.cmd"), "");
    writeFileSync(join(bin, "pi-launcher.js"), "");
    writeFileSync(join(install, "current-version"), "1.12.0\n");
    writeFileSync(join(pkg, "package.json"), '{"type":"module"}');
    writeFileSync(join(pkg, "dist", "core", "session-manager.js"), `
      export class SessionManager {
        static listAll() {
          return [{ id: "managed", created: new Date(0), modified: new Date(0) }];
        }
      }
    `);
    const brokenBin = join(root, "broken", "bin");
    mkdirSync(brokenBin, { recursive: true });
    writeFileSync(join(brokenBin, "pi.cmd"), "");
    writeFileSync(join(brokenBin, "pi-launcher.js"), "");
    const result = spawnSync(process.execPath, [script, "pi"], {
      encoding: "utf8", timeout: 30000, windowsHide: true,
      env: { ...process.env, PATH: `${brokenBin};${bin};${join(process.env.SystemRoot, "System32")}` },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).sessions[0].id, "managed");
  } finally {
    rmSync(root, { recursive: true });
  }
}
