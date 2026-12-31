// Run the actual search commands in a temporary Space, with only Herdr's exec bridge stubbed.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { registerHooks } = require("node:module");
const os = require("node:os");
const { join } = require("node:path");

const host = globalThis.herdrStub = { home: join(__dirname, "../..") };
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "herdr" ? { url: "herdr:stub", shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    if (url !== "herdr:stub") return next(url, context);
    return { format: "module", shortCircuit: true, source: `
      export const exec = async (...args) => globalThis.herdrStub.exec(...args);
      export const appHome = () => globalThis.herdrStub.home;
      export const settings = () => ({});
      export const window = () => ({ platform: globalThis.herdrStub.platform });
    ` };
  },
});

(async () => {
  const { searchPaths, pathTree, RESULT_ROWS } = await import("./path-search.js");
  const base = fs.mkdtempSync(join(os.tmpdir(), "herdr-path-search-"));
  const run = (command, args, { cwd }) => {
    const r = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 8 << 20 });
    if (r.error) throw r.error;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const file = "zz-Needle/中文 'file[1].txt";
  async function exercise() {
    const search = query => searchPaths(base, null, query);
    assert.deepEqual(await search("needle"), { entries: [["another-needle", true], ["zz-Needle", true]], more: false, partial: false });
    const tree = pathTree((await search("file[1]")).entries);
    assert.deepEqual([...tree.keys()], ["another-needle", "zz-Needle"]);
    assert.equal(tree.get("zz-Needle").children.get(file.split("/")[1]).dir, false);
    assert.deepEqual((await search("中文 'file[1]")).entries, [[file, false]]);
    const broad = await search("early-");
    assert.equal(broad.entries.length, RESULT_ROWS, `${host.platform}: ${JSON.stringify(broad).slice(0, 200)}`);
    assert.equal(broad.more, true);
    assert.deepEqual((await search("early-5004")).entries, [["early-5004.txt", false]]);
  }
  try {
    fs.mkdirSync(join(base, "zz-Needle"));
    fs.writeFileSync(join(base, file), "");
    fs.mkdirSync(join(base, "another-needle"));
    fs.writeFileSync(join(base, "another-needle", "file[1].txt"), "");
    for (let i = 0; i <= RESULT_ROWS; i++) fs.writeFileSync(join(base, "another-needle", `child-${i}`), "");
    for (let i = 0; i < 5005; i++) fs.closeSync(fs.openSync(join(base, `early-${String(i).padStart(4, "0")}.txt`), "w"));
    host.exec = run;
    for (const platform of process.platform === "win32" ? ["windows", "linux"] : ["linux"]) {
      host.platform = platform;
      await exercise();
    }
    assert.equal(run("git", ["init", "-q"], { cwd: base }).code, 0);
    fs.writeFileSync(join(base, ".gitignore"), "ignored*\n");
    fs.writeFileSync(join(base, "ignored-needle"), "");
    await exercise();
    assert.deepEqual((await searchPaths(join(base, "zz-Needle"), null, "[1]")).entries, [[file.split("/")[1], false]]);
    for (const query of ["missing", "ignored", "*"]) assert.deepEqual((await searchPaths(base, null, query)).entries, []);
    host.exec = () => ({ code: 0, stdout: "match-a\0match-b", stderr: "" });
    assert.deepEqual(await searchPaths(base, null, "match"), { entries: [["match-a", false]], more: false, partial: true });
    console.log("path-search: ok (5,005 files before target, broad and narrow queries, Git and filesystem)");
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); }
    catch { console.warn("left behind:", base); } // A closed git process can still hold the folder on Windows.
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
