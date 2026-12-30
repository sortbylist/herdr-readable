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
    // A junction keeps directory attributes even though it is a reparse point.
    fs.symlinkSync(real, join(base, "linked"), "junction");

    const { listWindows, powerShellError } = await import("./powershell.js");
    assert.match(powerShellError(new Error("cannot start pwsh.exe: program not found")), /PowerShell 7 is missing/);
    assert.equal(powerShellError(new Error("Cannot find path 'C:\\pwsh\\foo.png'")), "Cannot find path 'C:\\pwsh\\foo.png'");
    host.spawn = (command, args, options) => spawnSync(command, args, { ...options, encoding: "utf8", maxBuffer: 8 << 20 });
    const rows = await listWindows(base, null);
    const byName = Object.fromEntries(rows.map(row => [row.name, row]));

    assert.deepEqual(byName.real, { name: "real", link: false, dir: true });
    assert.deepEqual(byName.plain, { name: "plain", link: false, dir: true });
    assert.deepEqual(byName.linked, { name: "linked", link: true, dir: true });
    assert.equal(Object.keys(byName).length, 3);
    console.log("powershell: folder listing, plain entries and directory links passed");
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); }
    catch { console.warn("left behind:", base); }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
