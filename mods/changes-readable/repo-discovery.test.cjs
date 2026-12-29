// Check discovery's folder cap: found before the limit, and reported past it.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { registerHooks } = require("node:module");
const os = require("node:os");
const { join } = require("node:path");

const host = globalThis.herdrStub = { platform: "windows" };
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "herdr" ? { url: "herdr:stub", shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    return url === "herdr:stub"
      ? { format: "module", shortCircuit: true, source: `
        export const exec = async (command, args, options) => {
          const run = globalThis.herdrStub.spawn(command, args, options);
          if (run.error) throw run.error;
          return { code: run.status, stdout: run.stdout, stderr: run.stderr };
        };
        export const settings = () => ({});
        export const window = () => ({ platform: globalThis.herdrStub.platform });
      ` }
      : next(url, context);
  },
});

(async () => {
  const base = fs.mkdtempSync(join(os.tmpdir(), "herdr-discovery-"));
  const makeRepo = path => {
    fs.mkdirSync(join(path, ".git"), { recursive: true });
    fs.writeFileSync(join(path, ".git", "HEAD"), "ref: refs/heads/main\n");
  };
  const fill = (parent, count, prefix) => {
    for (let i = 0; i < count; i++) fs.mkdirSync(join(parent, `${prefix}${i}`), { recursive: true });
  };
  try {
    const { discover } = await import("./repo-discovery.js");
    host.spawn = (command, args, options) => spawnSync(command, args, { ...options, encoding: "utf8", maxBuffer: 8 << 20 });
    // Only the shell this machine actually uses: Git Bash on Windows is far slower than PowerShell.
    for (const platform of [process.platform === "win32" ? "windows" : "linux"]) {
      host.platform = platform;
      const space = join(base, `${platform}-under`);
      fs.mkdirSync(space);
      makeRepo(join(space, "repo-a"));
      makeRepo(join(space, "group", "repo-b"));
      fill(space, 700, "filler-"); // Past the old 400 cap, under the new 2,000.
      const found = await discover({ cwd: space, on: null, extra: [], force: true });
      assert.equal(found.truncated, false, platform);
      assert.deepEqual(found.repos.map(repo => repo.root.split(/[\\/]/).pop()).sort(), ["repo-a", "repo-b"], platform);
      // The History heading names the branch the history starts from.
      assert.deepEqual(found.repos.map(repo => repo.branch).sort(), ["main", "main"], platform);

      const huge = join(base, `${platform}-over`);
      fs.mkdirSync(huge);
      for (let i = 0; i < 2100; i++) fs.mkdirSync(join(huge, `d${i}`), { recursive: true });
      const capped = await discover({ cwd: huge, on: null, extra: [], force: true });
      assert.equal(capped.truncated, true, platform);
    }
    const space = join(base, 'dot-rules');
    const main = join(space, 'group', 'api');
    const hidden = join(space, '.worktrees');
    const linked = join(hidden, 'task', 'api');
    const other = join(base, 'outside-wt');
    const meta = join(main, '.git', 'worktrees');
    makeRepo(main);
    makeRepo(join(hidden, 'unregistered'));
    makeRepo(join(space, 'group', '.another'));
    makeRepo(join(main, 'nested'));
    for (const [path, name] of [[linked, 'task'], [other, 'outside']]) {
      const admin = join(meta, name);
      fs.mkdirSync(admin, { recursive: true });
      fs.mkdirSync(path, { recursive: true });
      const rel = (from, to) => require('node:path').relative(from, to).split('\\').join('/');
      fs.writeFileSync(join(admin, 'commondir'), '../..\n');
      fs.writeFileSync(join(admin, 'HEAD'), `ref: refs/heads/${name}\n`);
      fs.writeFileSync(join(admin, 'gitdir'), rel(admin, join(path, '.git')) + '\n');
      fs.writeFileSync(join(path, '.git'), 'gitdir: ' + rel(path, admin) + '\n');
    }
    fs.writeFileSync(join(main, '.gitmodules'), '[submodule "sdk"]\n path = ".deps/my sdk"\n[submodule "missing"]\n path = missing\n');
    makeRepo(join(main, '.deps', 'my sdk'));
    for (const on of [null, 'remote-fixture']) {
      const found = await discover({ cwd: space, on, extra: [], force: true });
      assert.deepEqual(found.repos.map(repo => repo.name).sort(), ['.deps/my sdk', 'api', 'outside-wt', 'task/api'], String(on));
      const child = found.repos.find(repo => repo.kind === 'submodule');
      assert.equal(child.parent, found.repos.find(repo => repo.kind === 'main').key);
      assert.equal(child.on, on);
      const fromWorktree = await discover({ cwd: linked, on, extra: [join(hidden, 'unregistered')], force: true });
      assert.ok(fromWorktree.repos.some(repo => repo.name === 'unregistered' && repo.explicit));
      assert.ok(fromWorktree.repos.some(repo => repo.branch === 'task' && repo.explicit));
      assert.ok(fromWorktree.repos.some(repo => repo.name === 'outside-wt' && repo.kind === 'linked'));
    }
    console.log('discovery: folder cap, hidden directories, explicit roots, worktree registry and direct submodules passed');
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); }
    catch { console.warn("left behind:", base); } // A closed git process can still hold the folder on Windows.
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
