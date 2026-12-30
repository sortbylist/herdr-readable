// Exercise History commands against both Git object formats and literal filenames.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { registerHooks } = require("node:module");
const os = require("node:os");
const { join } = require("node:path");

const base = fs.mkdtempSync(join(os.tmpdir(), "herdr-git-history-"));
globalThis.historyTestExec = (command, args, { cwd }) => {
  const run = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (run.error) throw run.error;
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
};
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "herdr" ? { url: "herdr:stub", shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    return url === "herdr:stub"
      ? { format: "module", shortCircuit: true, source: "export const exec = async (...args) => globalThis.historyTestExec(...args);" }
      : next(url, context);
  },
});

(async () => {
  try {
    const git = await import("./git.js");
    for (const format of ["sha1", "sha256"]) {
      const root = fs.mkdirSync(join(base, format), { recursive: true });
      const repo = { root };
      const run = (...args) => {
        const result = globalThis.historyTestExec("git", args, { cwd: root });
        assert.equal(result.code, 0, result.stderr);
        return result;
      };
      run("init", "-q", "-b", "main", `--object-format=${format}`);
      const commit = message => {
        run("add", "--all");
        run("-c", "user.name=History Test", "-c", "user.email=history@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", message);
      };
      fs.writeFileSync(join(root, "a[1].txt"), "literal-root\n");
      fs.writeFileSync(join(root, "a1.txt"), "different-root\n");
      commit("Root commit\n\nSearchable body");
      run("branch", "topic");
      fs.appendFileSync(join(root, "a[1].txt"), "literal-next\n");
      fs.appendFileSync(join(root, "a1.txt"), "different-next\n");
      commit("Second commit");
      run("tag", "topic");
      const entries = await git.log(repo, null);
      const topic = (await git.branchesContaining(repo, entries[1].hash)).local.find(branch => branch.name === "topic");
      assert.deepEqual((await git.log(repo, topic.ref)).map(entry => entry.hash), [entries[1].hash]);
      assert.match(entries[1].body, /Searchable body/);
      // What the merged history panel asks of a repository: a page, the next page, a search
      // over every ref, and a commit named by its hash.
      assert.deepEqual((await git.log(repo, null, { limit: 1 })).map(entry => entry.hash), [entries[0].hash]);
      assert.deepEqual((await git.log(repo, null, { limit: 1, skip: 1 })).map(entry => entry.hash), [entries[1].hash]);
      assert.deepEqual((await git.log(repo, null, { grep: "searchable" })).map(entry => entry.hash), [entries[1].hash]);
      assert.deepEqual((await git.log(repo, null, { grep: "history test" })).map(entry => entry.hash),
        entries.map(entry => entry.hash)); // Both commits are by that author.
      assert.deepEqual((await git.log(repo, null, { grep: entries[0].short })).map(entry => entry.hash), [entries[0].hash]);
      assert.deepEqual((await git.log(repo, null, { grep: entries[0].hash })).map(entry => entry.hash), [entries[0].hash]);
      assert.equal(typeof entries[0].commitTime, "number");
      assert.ok(entries[0].commitTime > 0);
      assert.deepEqual(await git.log(repo, null, { grep: "nothing matches this" }), []);
      // A hex-like English word still searches messages even if it looks like a short hash.
      fs.writeFileSync(join(root, "cafe.txt"), "cafe\n");
      commit("Visit cafe");
      const cafeHits = await git.log(repo, null, { grep: "cafe" });
      assert.ok(cafeHits.some(entry => entry.subject === "Visit cafe"));
      run("reset", "-q", "--hard", "HEAD~1");
      // Every ref: a commit HEAD does not have is found all the same.
      run("checkout", "-q", "-b", "side");
      fs.writeFileSync(join(root, "side.txt"), "side\n");
      commit("Side branch commit");
      run("checkout", "-q", "main");
      const side = (await git.log(repo, "refs/heads/side"))[0];
      assert.equal((await git.log(repo, null)).some(entry => entry.hash === side.hash), false);
      assert.equal((await git.log(repo, null, { all: true })).some(entry => entry.hash === side.hash), true);
      for (const [i, entry] of entries.entries()) {
        assert.equal((await git.commitFiles(repo, entry)).length, 2);
        const { stdout } = await git.commitFileDiff(repo, entry, "a[1].txt");
        assert.match(stdout, i ? /\+literal-root/ : /\+literal-next/);
        assert.doesNotMatch(stdout, /different-/);
      }
      // One preview for the whole change: staged and unstaged lines appear together.
      fs.appendFileSync(join(root, "a[1].txt"), "staged-line\n");
      run("add", "--", "a[1].txt");
      fs.appendFileSync(join(root, "a[1].txt"), "worktree-line\n");
      const combined = (await git.diff(repo, "a[1].txt", { hasHead: true, staged: true })).stdout;
      assert.match(combined, /\+staged-line/);
      assert.match(combined, /\+worktree-line/);
      // Staged, then the working tree put back to HEAD: the preview stays HEAD against the disk,
      // so it is empty and the panel explains that Commit uses the staged change.
      run("restore", "--worktree", "--source=HEAD", "--", "a[1].txt");
      assert.equal((await git.diff(repo, "a[1].txt", { hasHead: true, staged: true })).stdout, "");
      run("reset", "-q", "--hard");

      run("config", "diff.renames", "false");
      run("mv", "--", "a[1].txt", "renamed[1].txt");
      run("mv", "--", "a1.txt", "renamed1.txt");
      fs.appendFileSync(join(root, "renamed[1].txt"), "rename-edit\n");
      commit("Rename two files");
      const [renameCommit] = await git.log(repo, null, { limit: 1 });
      const renamed = await git.commitFiles(repo, renameCommit);
      assert.deepEqual(renamed, [
        { path: "renamed1.txt", letter: "R", previous: "a1.txt" },
        { path: "renamed[1].txt", letter: "R", previous: "a[1].txt" },
      ]);
      const unchanged = await git.commitFileDiff(repo, renameCommit, "renamed1.txt", "a1.txt");
      assert.match(unchanged.stdout, /^rename to renamed1\.txt$/m);
      assert.doesNotMatch(unchanged.stdout, /^@@/m);
      const edited = await git.commitFileDiff(repo, renameCommit, "renamed[1].txt", "a[1].txt");
      assert.match(edited.stdout, /^rename from a\[1\]\.txt$/m);
      assert.match(edited.stdout, /^rename to renamed\[1\]\.txt$/m);
      assert.match(edited.stdout, /^\+rename-edit$/m);
      assert.doesNotMatch(edited.stdout, /^rename to renamed1\.txt$/m);

      // Without a first commit there is no HEAD to compare against.
      const blankRoot = fs.mkdirSync(join(base, `${format}-blank`), { recursive: true });
      const blank = { root: blankRoot };
      const runBlank = (...args) => {
        const result = globalThis.historyTestExec("git", args, { cwd: blankRoot });
        assert.equal(result.code, 0, result.stderr);
        return result;
      };
      runBlank("init", "-q", "-b", "main", `--object-format=${format}`);
      fs.writeFileSync(join(blankRoot, "new.txt"), "brand new\n");
      runBlank("add", "--all");
      assert.equal(await git.head(blank), null);
      // No HEAD: the index is what "everything so far" means, and the working tree adds nothing.
      assert.match((await git.diff(blank, "new.txt", { hasHead: false, staged: true })).stdout, /\+brand new/);
      fs.appendFileSync(join(blankRoot, "new.txt"), "more\n");
      const unstaged = (await git.diff(blank, "new.txt", { hasHead: false, staged: true })).stdout;
      assert.match(unstaged, /\+more/);
      assert.doesNotMatch(unstaged, /\+brand new/);
    }
    const same = { branch: "main", head: "a" };
    assert.equal(git.revisionChanged(same, { branch: "main", head: "a" }), false);
    assert.equal(git.revisionChanged(same, { branch: "main", head: "b" }), true);
    assert.equal(git.revisionChanged(same, { branch: "other", head: "a" }), true);
    assert.equal(git.revisionChanged({ branch: "(detached)", head: "a" }, { branch: "HEAD", head: "a" }), false);
    assert.equal(git.revisionChanged({ branch: "(detached)", head: "a" }, { branch: "main", head: "a" }), true);
    assert.equal(git.revisionChanged(null, { branch: "main", head: "a" }), false);
    console.log("git history: ok (SHA-1, SHA-256, literal filenames, combined diff, revision guard, paging, search)");
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); }
    catch { console.warn("left behind:", base); } // A closed git process can still hold the folder on Windows.
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
