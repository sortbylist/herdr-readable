// The Windows folder listing runs under PowerShell 7. A directory link must still read as
// a directory there: PowerShell 7 reports LinkType Target as one string, so indexing it
// yields the first character instead of the path.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { registerHooks } = require("node:module");
const os = require("node:os");
const { join } = require("node:path");

const host = globalThis.herdrStub = {};
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "herdr" ? { url: "herdr:stub", shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    if (url !== "herdr:stub") return next(url, context);
    return { format: "module", shortCircuit: true, source: `
      export const exec = async (command, args, options) => {
        const run = globalThis.herdrStub.spawn(command, args, options);
        if (run.error) throw run.error;
        return { code: run.status, stdout: run.stdout, stderr: run.stderr };
      };
        export const appHome = () => globalThis.herdrStub.home;
    ` };
  },
});

(async () => {
  if (process.platform !== "win32") {
    console.log("powershell: skipped (Windows only)");
    return;
  }
  const base = fs.mkdtempSync(join(os.tmpdir(), "herdr-powershell-"));
  try {
    const real = join(base, "real");
    fs.mkdirSync(real);
    fs.writeFileSync(join(real, "note.txt"), "hi");
    fs.mkdirSync(join(base, "plain"));
    fs.mkdirSync(join(base, ".git"));
    fs.writeFileSync(join(base, ".隐藏 文件"), "");
    // A junction keeps directory attributes even though it is a reparse point.
    fs.symlinkSync(real, join(base, "linked"), "junction");
    fs.symlinkSync(join(base, "missing"), join(base, "dangling"), "junction");

    const { listWindows, powerShellError } = await import("./powershell.js");
    assert.match(powerShellError(new Error("cannot start pwsh.exe: program not found")), /PowerShell 7 is missing/);
    assert.equal(powerShellError(new Error("Cannot find path 'C:\\pwsh\\foo.png'")), "Cannot find path 'C:\\pwsh\\foo.png'");
    host.home = join(__dirname, "../..");
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push(command);
      return spawnSync(command, args, { ...options, encoding: "utf8", maxBuffer: 8 << 20 });
    };
    host.spawn = spawn;
    const rows = await listWindows(base, null);
    assert.deepEqual(calls.splice(0), ["node"]);
    const byName = Object.fromEntries(rows.map(row => [row.name, row]));

    assert.deepEqual(byName.real, { name: "real", link: false, dir: true });
    assert.deepEqual(byName.plain, { name: "plain", link: false, dir: true });
    assert.deepEqual(byName.linked, { name: "linked", link: true, dir: true });
    assert.deepEqual(byName.dangling, { name: "dangling", link: true, dir: false });
    assert.deepEqual(byName[".隐藏 文件"], { name: ".隐藏 文件", link: false, dir: false });
    assert.equal(rows.length, 5);
    assert.deepEqual(await listWindows(join(base, "plain"), null), []);
    assert.deepEqual(await listWindows(real, null), [{ name: "note.txt", link: false, dir: false }]);
    assert.deepEqual(calls.splice(0), ["node", "node"]);

    await assert.rejects(listWindows(join(base, "missing"), null), /ENOENT/);
    assert.deepEqual(calls.splice(0), ["node"]);
    host.spawn = (command, args, options) => {
      if (command !== "node") return spawn(command, args, options);
      calls.push(command);
      throw new Error("cannot start node: program not found");
    };
    const fallback = await listWindows(base, null);
    assert.deepEqual(calls.splice(0), ["node", "pwsh.exe"]);
    assert.deepEqual(Object.fromEntries(fallback.map(row => [row.name, row])), byName);
    host.spawn = spawn;
    assert.deepEqual(await listWindows(real, "remote"), [{ name: "note.txt", link: false, dir: false }]);
    assert.deepEqual(calls.splice(0), ["pwsh.exe"]);

    for (let index = 0; index < 502; index++) fs.writeFileSync(join(real, String(index)), "");
    assert.equal((await listWindows(real, null)).length, 501);
    console.log("files: Windows listing, links, limits, missing folder, Node fallback and remote routing passed");
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); }
    catch { console.warn("left behind:", base); }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
