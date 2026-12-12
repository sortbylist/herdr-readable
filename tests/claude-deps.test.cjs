// Exercise the installer's reuse check with a local dependency tree, without npm or a registry.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const source = path.join(__dirname, "../mods/agent-session-history");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-deps-"));
const probe = path.join(temp, "check-deps.cjs");
const mod = path.join(temp, "installed");
const modules = path.join(mod, "node_modules");
const name = "@anthropic-ai/claude-agent-sdk";
const sdk = path.join(modules, name);
const manifest = { dependencies: { [name]: "1.0.0" } };
const packages = { [`node_modules/${name}`]: { version: "1.0.0", integrity: "test" } };
const write = (dir, file, data) => fs.writeFileSync(path.join(dir, file), JSON.stringify(data));
const check = expected => assert.equal(spawnSync(process.execPath, [probe, mod]).status, expected);
try {
  fs.mkdirSync(sdk, { recursive: true });
  fs.copyFileSync(path.join(source, "check-deps.cjs"), probe);
  for (const dir of [mod, temp]) {
    write(dir, "package.json", manifest);
    write(dir, "package-lock.json", { packages });
  }
  write(modules, ".package-lock.json", { packages });
  write(sdk, "package.json", { name, version: "1.0.0", type: "module", main: "sdk.js" });
  fs.writeFileSync(path.join(sdk, "sdk.js"), "export function listSessions() {} export function archiveSession() {} export function unarchiveSession() {}");
  check(0);
  write(modules, ".package-lock.json", { packages: {} });
  check(1);
  write(modules, ".package-lock.json", { packages });
  write(mod, "package-lock.json", { packages: {} });
  check(1);
  write(mod, "package-lock.json", { packages });
  fs.unlinkSync(path.join(sdk, "sdk.js"));
  check(1);
  console.log("Claude dependency reuse checks passed");
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
