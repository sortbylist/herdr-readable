// The session a terminal runs is found from its argv, from a checkpoint, or from the
// session the Claude Code CLI reports for the terminal's foreground process. None of
// them may claim a session that is not there.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const script = join(__dirname, "local-history.cjs");
const lookup = (payload, agent = "claude", env = process.env) => {
  const result = spawnSync(process.execPath, [script, "terminal-session", agent, JSON.stringify(payload)], {
    encoding: "utf8", timeout: 30000, windowsHide: true, env,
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

// Claude --fork-session 启动的子会话不能误绑定到命令行中的父会话 ID（含 -r / --resume= / -Command 形式）。
{
  const claudeRoot = mkdtempSync(join(__dirname, ".herdr-claude-fork-"));
  const parentId = "11111111-1111-4111-8111-111111111111";
  try {
    const projectDir = join(claudeRoot, "projects", "test-project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, `${parentId}.jsonl`), "{}\n");
    const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeRoot };
    assert.deepEqual(lookup({
      argv: ["claude", "--resume", parentId],
      cwd: "D:\\somewhere", address: "tZZZ", created: 1, pid: 1,
    }, "claude", env), { state: "bound", session: parentId, cwd: "D:\\somewhere" });
    assert.deepEqual(lookup({
      argv: ["claude", `--resume=${parentId}`],
      cwd: "D:\\somewhere", address: "tZZZ", created: 1, pid: 1,
    }, "claude", env), { state: "bound", session: parentId, cwd: "D:\\somewhere" });
    assert.deepEqual(lookup({
      argv: ["claude", "-r", parentId],
      cwd: "D:\\somewhere", address: "tZZZ", created: 1, pid: 1,
    }, "claude", env), { state: "bound", session: parentId, cwd: "D:\\somewhere" });
    assert.deepEqual(lookup({
      argv: ["claude", "--resume", parentId, "--fork-session"],
      cwd: "D:\\somewhere", address: "tZZZ", created: 1, pid: 1,
    }, "claude", env), { state: "unbound" });
    assert.deepEqual(lookup({
      argv: ["claude", "-r", parentId, "--fork-session"],
      cwd: "D:\\somewhere", address: "tZZZ", created: 1, pid: 1,
    }, "claude", env), { state: "unbound" });
    assert.deepEqual(lookup({
      argv: ["pwsh.exe", "-NoExit", "-Command", `& 'claude' '--resume=${parentId}' '--fork-session'`],
      cwd: "D:\\somewhere", address: "tZZZ", created: 1, pid: 1,
    }, "claude", env), { state: "unbound" });
  } finally {
    rmSync(claudeRoot, { recursive: true });
  }
}

// Pi 终端会话识别：带空格路径不被拆断、存活检查点需匹配终端与目录、--fork 参数不得误绑定父会话。
{
  const piRoot = mkdtempSync(join(__dirname, ".herdr-pi-bind-"));
  try {
    const spacedDir = join(piRoot, "with space");
    mkdirSync(spacedDir, { recursive: true });
    const parentFile = join(spacedDir, "parent session.jsonl");
    const childFile = join(spacedDir, "child session.jsonl");
    writeFileSync(parentFile, "{}\n");
    writeFileSync(childFile, "{}\n");
    const checkpoints = join(piRoot, "herdr-session-recovery", "checkpoints", "testcore");
    mkdirSync(checkpoints, { recursive: true });
    const env = { ...process.env, LOCALAPPDATA: piRoot, HC_SESSION: "testcore" };
    assert.deepEqual(lookup({
      argv: ["pi", "--fork", parentFile],
      cwd: "D:\\somewhere", address: "tpi1", created: 1, pid: 1,
    }, "pi", env), { state: "unbound" });
    assert.deepEqual(lookup({
      argv: ["pi", `--fork=${parentFile}`],
      cwd: "D:\\somewhere", address: "tpi1", created: 1, pid: 1,
    }, "pi", env), { state: "unbound" });
    assert.deepEqual(lookup({
      argv: ["pi", "--session", parentFile],
      cwd: "D:\\somewhere", address: "tpi1", created: 1, pid: 1,
    }, "pi", env), { state: "bound", session: parentFile, cwd: "D:\\somewhere" });
    assert.deepEqual(lookup({
      argv: ["pi", `--session=${parentFile}`],
      cwd: "D:\\somewhere", address: "tpi1", created: 1, pid: 1,
    }, "pi", env), { state: "bound", session: parentFile, cwd: "D:\\somewhere" });
    // 目录不匹配的陈旧检查点不得绑定。
    writeFileSync(join(checkpoints, "tpi1.json"), JSON.stringify({
      terminal: "tpi1", agent: "pi", session: childFile, file: childFile,
      folder: "D:\\other", pid: process.pid,
    }));
    assert.deepEqual(lookup({
      argv: ["pi", "--fork", parentFile],
      cwd: "D:\\child", address: "tpi1", created: 1, pid: 1,
    }, "pi", env), { state: "unbound" });
    // 终端与目录匹配的存活检查点正确绑定子会话。
    writeFileSync(join(checkpoints, "tpi1.json"), JSON.stringify({
      terminal: "tpi1", agent: "pi", session: childFile, file: childFile,
      folder: "D:\\child", pid: process.pid,
    }));
    assert.deepEqual(lookup({
      argv: ["pi", "--fork", parentFile],
      cwd: "D:\\child", address: "tpi1", created: 1, pid: 1,
    }, "pi", env), { state: "bound", session: childFile, cwd: "D:\\child" });
  } finally {
    rmSync(piRoot, { recursive: true });
  }
}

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
