// The session a terminal runs is found from its argv, from a checkpoint, or from the
// session the Claude Code CLI reports for the terminal's foreground process. None of
// them may claim a session that is not there.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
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

console.log("local-history: a terminal with no session to claim is left unbound");
