import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Popup, Scrollbar, TextView, v_resizable, resizable_panel } from "gpui-base";
import { spaces, readTextFile, watchFolder, theme, settings, props, pickFolder } from "herdr";
import { ContentFind } from "./content-find.js";
import { DiffView } from "./diff-view.js";
import { withInputPaste } from "./input-paste.js";
import { canOpenExplorer, explorerMenu } from "./explorer-row.js";
import { imagePath, ImageViewport, loadImage } from "./image-preview.js";
import * as git from "./git.js";

function location() {
  const space = spaces().find((entry) => entry.active);
  return { cwd: space?.folder, on: space?.machine ?? null, space: space?.id };
}
const key = () => JSON.stringify(location());
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const markdownPath = (path) => /\.(?:md|markdown|mdown|mkd)$/i.test(path ?? "");
const stagedCount = (data) => data?.files.filter((file) => file.staged).length ?? 0;
const compares = (file) => file ? [...(file.staged ? ["staged"] : []), ...(file.unstaged ? ["unstaged"] : [])] : [];

function action(id, icon, label, active, t, onClick, size = 24) {
  return div().id(id).size(size).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
    .accessibility_label(label).tooltip(label)
    .text_color(active ? t.foreground : t.muted).when(active, (el) => el.bg(t.selected))
    .hover((style) => style.bg(t.hover)).on_click(onClick).child(svg(`mods/${icon}.svg`).size(size - 9));
}

function buildTree(files) {
  const root = { path: "", name: "", folders: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/"), name = parts.pop();
    let folder = root;
    for (const part of parts) {
      if (!folder.folders.has(part)) {
        folder.folders.set(part, { path: folder.path ? `${folder.path}/${part}` : part, name: part, folders: new Map(), files: [] });
      }
      folder = folder.folders.get(part);
    }
    folder.files.push({ file, name });
  }
  return root;
}

export default class Git extends View {
  init(_props, cx) {
    this.mode = localStorage.getItem("git.mode") === "history" ? "history" : "changes";
    this.handle = cx.focus_handle();
    this.diff = new DiffView(cx);
    this.diffText = "";
    this.diffTarget = { select: (range) => this.diff.reveal(range) };
    this.find = new ContentFind(this.handle, cx);
    this.imageViewport = new ImageViewport();
    this.wrap = localStorage.getItem("diff.wrap") !== "false";
    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_event, cx) => {
      this.message = this.input.value();
      cx.notify();
    });
    this.input.on("submit", (_event, cx) => this.commit(cx));
    this.input.on("focus", (_event, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_event, cx) => { this.typing = false; this.saveDraft(); cx.notify(); });
    this.reset("", null);
    this.refresh(cx, true);
    cx.timer.every(500, cx => this.tick(cx));
  }

  reset(spaceKey, space) {
    this.spaceKey = spaceKey;
    this.space = space ?? null;
    this.repos = [];
    this.status = new Map();
    this.gen = 0;
    this.loading = false;
    this.discoverAt = 0;
    this.pollAt = 0;
    this.dirtyAt = 0;
    this.watchers = new Map();
    this.open = null;
    this.compare = "unstaged";
    this.folders = new Set();
    this.closedRepos = new Set();
    this.target = null;
    this.message = "";
    this.input.set_value("");
    this.note = null;
    this.filter = null;
    this.filterOpen = false;
    this.targetOpen = false;
    this.previewToken = null;
    this.preview = null;
    this.image = null;
    this.imageViewport.reset();
    this.missingRoots = [];
    this.truncatedScan = false;
    this.autoOpened = null;
    this.markdown = false;
    this.history = { commits: [], selected: null, detail: null, branches: null, tags: [], ref: null, loading: false, error: null, at: 0 };
    this.setLines([]);
    this.find.hide();
    this.updateFindTarget();
    this.loadDraft();
  }

  drafts() {
    try { return JSON.parse(localStorage.getItem("git.drafts") ?? "{}"); } catch { return {}; }
  }

  loadDraft() {
    const space = this.drafts()[this.space] ?? {};
    this.message = this.target ? space[this.target] ?? "" : "";
    this.input.set_value(this.message);
  }

  saveDraft() {
    if (!this.space || !this.target) return;
    const all = this.drafts(), space = all[this.space] ?? (all[this.space] = {});
    if (this.message.trim()) space[this.target] = this.message;
    else delete space[this.target];
    localStorage.setItem("git.drafts", JSON.stringify(all));
  }

  tick(cx) {
    if (this.loading || this.busy) return;
    const now = Date.now();
    if (this.dirtyAt && now >= this.dirtyAt) { this.dirtyAt = 0; this.refresh(cx); return; }
    if (now >= this.pollAt) this.refresh(cx);
    else if (this.mode === "history" && this.historyRepo() && !this.history.at) this.loadHistory(cx);
  }

  refresh(cx, force = false) {
    const { cwd, on, space } = location(), next = key();
    if (next !== this.spaceKey) this.reset(next, space);
    if (!cwd) { this.repos = []; this.pollAt = Date.now() + 10000; return; }
    if (this.loading || this.busy) return;
    const now = Date.now(), gen = ++this.gen;
    this.loading = true;
    this.pollAt = now + 10000;
    cx.spawn(async cx => {
      try {
        if (force || !this.repos.length || now >= this.discoverAt) {
          const found = await git.discover({ cwd, on, extra: git.addableRoots(this.space) });
          if (this.gen !== gen) return;
          this.applyDiscovery(found, cx);
          this.discoverAt = Date.now() + 30000;
        }
        const request = { after: now + 1, visiting: force, urgent: force, allowInactive: force };
        await Promise.all(this.repos.map(repo => new Promise(resolve => {
          cx.spawn(async cx => {
            try {
              const data = await git.readRepo(repo, cx, () => this.gen === gen, request);
              if (this.gen === gen) {
                if (data) this.applyRepo(repo.key, data, cx);
                else this.pollAt = Date.now() + 10000;
              }
            } catch (error) {
              if (this.gen === gen) this.applyRepoError(repo.key, error, cx);
            } finally {
              resolve();
            }
          });
        })));
      } finally {
        if (this.gen === gen) {
          this.loading = false;
          if (this.mode === "history" && !this.history.at) this.loadHistory(cx);
          // Open the first change of the first repository once, after every scan settled.
          const first = this.visibleRepos().find((repo) => this.status.get(repo.key)?.files.length);
          if (this.mode === "changes" && !this.open && this.autoOpened !== this.spaceKey && first) {
            this.autoOpened = this.spaceKey;
            this.pick(first.key, this.status.get(first.key).files[0].path, cx);
          }
        }
        cx.notify();
      }
    });
  }

  applyDiscovery(found, cx) {
    const keys = new Set(found.repos.map((repo) => repo.key));
    for (const repoKey of [...this.watchers.keys()]) if (!keys.has(repoKey)) this.watchers.delete(repoKey);
    this.repos = found.repos;
    this.missingRoots = found.missing;
    this.truncatedScan = found.truncated;
    if (this.filter && !keys.has(this.filter)) this.filter = null;
    for (const repoKey of [...this.status.keys()]) if (!keys.has(repoKey)) this.status.delete(repoKey);
    if (this.open && !keys.has(this.open.key)) this.closePreview(cx);
    if (this.target && !keys.has(this.target)) { this.saveDraft(); this.target = null; this.loadDraft(); }
    if (!this.target) { this.target = this.defaultTarget(); this.loadDraft(); }
    for (const repo of this.repos) this.watch(repo, cx);
  }

  defaultTarget() {
    const staged = this.repos.find((repo) => stagedCount(this.status.get(repo.key)) > 0);
    return (staged ?? this.repos[0])?.key ?? null;
  }

  applyRepo(repoKey, data, cx) {
    this.status.set(repoKey, data);
    this.pollAt = this.pollAt ? Math.min(this.pollAt, data.pollAt) : data.pollAt;
    if (!this.target) { this.target = this.defaultTarget(); this.loadDraft(); }
    if (this.open?.key === repoKey) {
      const file = data.files.find((entry) => entry.path === this.open.path);
      if (!file) this.closePreview(cx);
      else if (!compares(file).includes(this.compare)) {
        this.compare = compares(file).at(-1) ?? "unstaged";
        this.reloadPreview(cx);
      }
    }
    cx.notify();
  }

  applyRepoError(repoKey, error, cx) {
    this.status.set(repoKey, { error: String(error.message ?? error), files: [], pollAt: Date.now() + 10000 });
    cx.notify();
  }

  watch(repo, cx) {
    if (repo.on || this.watchers.has(repo.key)) return;
    const token = {};
    this.watchers.set(repo.key, token);
    cx.spawn(async cx => {
      while (this.watchers.get(repo.key) === token && key() === this.spaceKey) {
        try { await watchFolder(repo.root); } catch { await cx.sleep(10000); continue; }
        if (this.watchers.get(repo.key) !== token) return;
        this.dirtyAt = Date.now() + 200;
        cx.notify();
      }
    });
  }

  closePreview(cx) {
    this.open = null;
    this.preview = null;
    this.image = null;
    this.imageViewport.reset();
    this.setLines([]);
    this.find.hide();
    this.updateFindTarget();
    cx.notify();
  }

  repoFor(repoKey) {
    return this.repos.find((repo) => repo.key === repoKey);
  }

  fileFor(selection) {
    return this.status.get(selection?.key)?.files.find((file) => file.path === selection.path);
  }

  visibleRepos() {
    return this.filter && this.repoFor(this.filter) ? [this.repoFor(this.filter)] : this.repos;
  }

  historyRepo() {
    return (this.filter && this.repoFor(this.filter)) || this.repos[0] || null;
  }

  pick(repoKey, path, cx) {
    if (this.open?.key === repoKey && this.open?.path === path) { this.closePreview(cx); return; }
    this.open = { key: repoKey, path };
    this.preview = null;
    this.image = null;
    this.imageViewport.reset();
    this.setLines([]);
    const modes = compares(this.fileFor(this.open));
    this.compare = modes.includes("unstaged") ? "unstaged" : modes[0] ?? "unstaged";
    if (!this.find.open) this.handle.focus();
    this.reloadPreview(cx);
  }

  reloadPreview(cx) {
    const selection = this.open;
    if (!selection) return;
    const repo = this.repoFor(selection.key), file = this.fileFor(selection);
    if (!repo || !file) return;
    const token = this.previewToken = {};
    const current = () => this.previewToken === token && key() === this.spaceKey;
    if (imagePath(selection.path)) {
      cx.spawn(async cx => {
        try {
          if (file.letter === "D") throw new Error("This image was deleted");
          const preview = await loadImage(`${repo.root}/${selection.path}`, repo.on, this.image);
          if (current()) this.image = preview;
        } catch (error) {
          if (current()) this.image = { error: String(error.message ?? error) };
        }
        cx.notify();
      });
      return;
    }
    this.image = null;
    cx.spawn(async cx => {
      try {
        let lines;
        if (file.kind === "?" || (file.letter === "A" && !file.staged && !this.status.get(selection.key)?.hasHead)) {
          const text = await readTextFile(`${repo.root}/${selection.path}`, { on: repo.on }).catch(() => null);
          if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
          else if (text.includes("\0")) lines = ["Binary file · no text diff"];
          else {
            file.add = countLines(text);
            lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map((line) => `+${line}`)];
          }
        } else {
          const result = await git.diff(repo, selection.path, this.compare);
          if (result.code !== 0) throw new Error(result.stderr);
          const all = result.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((line) => line.startsWith("@@"));
          lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
        }
        if (!current()) return;
        this.setLines(lines.slice(0, 1500).map((line) => line.length > 4000 ? `${line.slice(0, 4000)}… (line truncated)` : line));
        if (this.markdown && markdownPath(selection.path)) await this.loadMarkdown(cx);
      } catch (error) {
        if (current()) this.note = `Cannot preview this diff: ${error.message ?? error}`;
      }
      cx.notify();
    });
  }

  setLines(lines) {
    const text = lines.join("\n").replace(/\r\n/g, "\n");
    if (text === this.diffText) return;
    this.diffText = text;
    this.diff.setLines(text ? text.split("\n") : []);
    this.updateFindTarget();
  }

  async loadMarkdown(cx) {
    const selection = this.open;
    const repo = this.repoFor(selection?.key), file = this.fileFor(selection);
    if (!repo || !file) return;
    let text = await readTextFile(`${repo.root}/${selection.path}`, { on: repo.on }).catch(() => null);
    if (text === null && file.letter === "D" && this.status.get(selection.key)?.hasHead) {
      const result = await git.show(repo, `HEAD:${selection.path}`).catch(() => null);
      if (result?.code === 0) text = result.stdout;
    }
    if (this.open !== selection || !this.markdown) return;
    this.preview = text === null || text.includes("\0")
      ? { error: "Cannot preview this Markdown file" }
      : { text: text.slice(0, 400000), truncated: text.length > 400000 };
    this.updateFindTarget();
    cx.notify();
  }

  showMarkdown(show, cx) {
    this.markdown = show;
    if (!this.find.open) this.handle.focus();
    if (show && markdownPath(this.open?.path)) {
      this.preview = null;
      cx.spawn(async cx => { await this.loadMarkdown(cx); cx.notify(); });
    }
    this.updateFindTarget();
    cx.notify();
  }

  updateFindTarget() {
    if (this.markdown && markdownPath(this.open?.path)) this.find.setTarget(this.preview?.text);
    else this.find.setTarget(this.diff.rows.length ? this.diff.text : undefined, this.diffTarget);
  }

  toggleFolder(repoKey, path, cx) {
    const id = `${repoKey}\u0000${path}`;
    if (!this.folders.delete(id)) this.folders.add(id);
    cx.notify();
  }

  setFoldersExpanded(expanded, cx) {
    const paths = [];
    if (!expanded) for (const repo of this.repos) {
      const tree = buildTree(this.status.get(repo.key)?.files ?? []), pending = [tree];
      while (pending.length) {
        const folder = pending.pop();
        for (const child of folder.folders.values()) { paths.push(`${repo.key}\u0000${child.path}`); pending.push(child); }
      }
    }
    this.folders = new Set(paths);
    cx.notify();
  }

  setMode(mode, cx) {
    this.mode = mode;
    localStorage.setItem("git.mode", mode);
    if (mode === "history") this.loadHistory(cx, true);
    cx.notify();
  }

  loadHistory(cx, force = false) {
    const repo = this.historyRepo();
    if (!repo) return;
    if (!force && this.history.at && Date.now() - this.history.at < 10000) return;
    const token = this.historyToken = {}, ref = this.history.ref;
    this.history = { ...this.history, commits: [], loading: true, error: null, at: Date.now() };
    cx.spawn(async cx => {
      try {
        const commits = await git.log(repo, ref);
        if (this.historyToken !== token) return;
        this.history.commits = commits;
        if (!commits.some((entry) => entry.hash === this.history.selected?.hash)) this.history.selected = null;
        if (!this.history.selected && commits.length) this.selectCommit(commits[0], cx);
      } catch (error) {
        if (this.historyToken === token) this.history.error = String(error.message ?? error);
      } finally {
        if (this.historyToken === token) this.history.loading = false;
        cx.notify();
      }
    });
  }

  selectCommit(commit, cx) {
    this.history.selected = commit;
    this.history.detail = null;
    this.history.branches = null;
    this.history.tags = [];
    const repo = this.historyRepo(), token = this.commitToken = {};
    if (!repo) return;
    cx.spawn(async cx => {
      try {
        const [detail, branches, tags] = await Promise.all([
          git.commitDetail(repo, commit.hash),
          git.branchesContaining(repo, commit.hash),
          git.tagsContaining(repo, commit.hash),
        ]);
        if (this.commitToken !== token) return;
        this.history.detail = detail;
        this.history.branches = branches;
        this.history.tags = tags;
      } catch (error) {
        if (this.commitToken === token) this.history.error = String(error.message ?? error);
      } finally {
        cx.notify();
      }
    });
    cx.notify();
  }

  setBranchRef(name, cx) {
    this.history.ref = name;
    this.history.selected = null;
    this.history.detail = null;
    this.loadHistory(cx, true);
    cx.notify();
  }

  setFilter(repoKey, cx) {
    if (repoKey !== this.filter) { this.history.ref = null; this.history.selected = null; this.history.detail = null; }
    this.filter = repoKey;
    this.filterOpen = false;
    if (this.mode === "history") this.loadHistory(cx, true);
    cx.notify();
  }

  async mutate(repo, run, cx) {
    if (this.busy) return;
    this.busy = true;
    this.note = null;
    cx.notify();
    try {
      const result = await run();
      if (result?.code !== 0) throw new Error((result.stderr || result.stdout || "").trim() || "git failed");
    } catch (error) {
      this.note = String(error.message ?? error);
    } finally {
      this.busy = false;
      this.refresh(cx, true);
      cx.notify();
    }
  }

  stageSelection(cx) {
    const repo = this.repoFor(this.open?.key), file = this.fileFor(this.open);
    if (repo && file) this.mutate(repo, () => git.stage(repo, file.path), cx);
  }

  unstageSelection(cx) {
    const repo = this.repoFor(this.open?.key), file = this.fileFor(this.open);
    if (repo && file) this.mutate(repo, () => git.unstage(repo, file.path), cx);
  }

  commit(cx) {
    const repo = this.repoFor(this.target), message = this.message.trim();
    if (!repo || !message || this.busy || this.loading || !stagedCount(this.status.get(repo.key))) return;
    this.busy = true;
    this.note = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const result = await git.commit(repo, message);
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || "").trim() || "git commit failed");
        this.message = "";
        this.input.set_value("");
        const all = this.drafts(), space = all[this.space] ?? {};
        delete space[repo.key];
        localStorage.setItem("git.drafts", JSON.stringify(all));
      } catch (error) {
        this.note = String(error.message ?? error);
      } finally {
        this.busy = false;
        this.refresh(cx, true);
        cx.notify();
      }
    });
  }

  pickTarget(repoKey, cx) {
    this.saveDraft();
    this.target = repoKey;
    this.loadDraft();
    this.targetOpen = false;
    cx.notify();
  }

  addFolder(cx) {
    const space = this.space;
    if (!space) return;
    cx.spawn(async cx => {
      const picked = await pickFolder({ prompt: "Add a Git repository" }).catch(() => null);
      if (!picked) return;
      const hit = await git.revParse(picked, null).catch(() => null);
      if (!hit) { this.note = "Not a Git repository"; cx.notify(); return; }
      if (git.rememberRoot(space, hit.root)) this.refresh(cx, true);
      else this.note = "That repository is already shown";
      cx.notify();
    });
  }

  forgetMissing(cx) {
    for (const path of this.missingRoots) git.forgetRoot(this.space, path);
    this.missingRoots = [];
    this.refresh(cx, true);
  }

  segment(id, label, active, onClick, t) {
    return div().id(id).h(20).px(6).flex_none().flex().items_center().rounded(4).text_size(11).cursor_pointer()
      .bg(active ? t.selected : t.raised).text_color(active ? t.foreground : t.muted)
      .hover((style) => style.bg(t.hover)).on_click(onClick).child(label);
  }

  changeRows(t, cx) {
    const rows = [];
    for (const repo of this.visibleRepos()) {
      const data = this.status.get(repo.key);
      if (!data) {
        rows.push(div().h(28).flex_none().px(10).text_color(t.dim).text_size(12).child(`${repo.name} · loading…`));
        continue;
      }
      if (data.error) {
        rows.push(div().id(`git-error-${repo.key}`).h(28).flex_none().px(10).text_color(t.ansi1).text_size(12)
          .truncate().tooltip(data.error).child(`${repo.name} · ${data.error}`));
        continue;
      }
      const closed = this.closedRepos.has(repo.key), staged = stagedCount(data);
      const anyUnstaged = data.files.some((file) => file.unstaged);
      rows.push(h_flex().id(`git-repo-${repo.key}`).h(30).flex_none().pl(6).pr(6).gap(6).items_center().rounded(6)
        .cursor_pointer().tooltip(`${repo.root} · ${data.branch ?? ""}`)
        .hover((style) => style.bg(t.hover)).on_click((_event, cx) => {
          if (!this.closedRepos.delete(repo.key)) this.closedRepos.add(repo.key);
          cx.notify();
        })
        .child(svg(`mods/files/chevron-${closed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
        .child(svg("mods/workspace-chrome/git-branch.svg").size(13).flex_none().text_color(t.muted))
        .child(div().flex_none().font_medium().child(repo.name))
        .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(data.branch ?? "(detached)"))
        .child(div().flex_1())
        .when(Boolean(staged), (el) => el.child(div().flex_none().px(4).rounded(4).bg(t.selected).text_size(10)
          .text_color(t.muted).tooltip(`${staged} staged`).child(`${staged}●`)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(String(data.files.length)))
        .when(anyUnstaged, (el) => el.child(action(`git-stage-all-${repo.key}`, "workspace-chrome/plus", "Stage all changes in this worktree", false, t,
          (event, cx) => { cx.stop_propagation(); this.mutate(repo, () => git.stageAll(repo), cx); }, 22)))
        .when(Boolean(staged), (el) => el.child(action(`git-unstage-all-${repo.key}`, "workspace-chrome/minus", "Unstage all changes in this worktree", false, t,
          (event, cx) => { cx.stop_propagation(); this.mutate(repo, () => git.unstageAll(repo), cx); }, 22))));
      if (closed) continue;
      const tree = buildTree(data.files), stack = [{ folder: tree, depth: -1 }];
      while (stack.length) {
        const { folder, depth } = stack.pop();
        if (folder.path) {
          const id = `${repo.key}\u0000${folder.path}`, expanded = !this.folders.has(id);
          rows.push(h_flex().id(`git-folder-${id}`).h(28).flex_none()
            .pl(8 + Math.min(depth, 8) * 16).pr(8).gap(7).items_center().rounded(7).cursor_pointer()
            .hover((style) => style.bg(t.hover)).tooltip(folder.path)
            .accessibility_label(`${expanded ? "Collapse" : "Expand"} ${folder.path}`)
            .on_click((_event, cx) => this.toggleFolder(repo.key, folder.path, cx))
            .child(svg(`mods/files/chevron-${expanded ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
            .child(svg("mods/files/folder.svg").size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().min_w(0).truncate().child(folder.name)));
          if (!expanded) continue;
        }
        const indent = 27 + Math.min(depth + 1, 8) * 16;
        for (const entry of folder.files) rows.push(this.changeFileRow(repo, entry, indent, t, cx));
        for (const child of [...folder.folders.values()].reverse()) stack.push({ folder: child, depth: depth + 1 });
      }
    }
    if (!rows.length && !this.repos.length) {
      rows.push(div().h(28).flex_none().px(10).text_color(t.dim).child(this.loading ? "Finding repositories…" : "No Git repositories"));
      rows.push(div().id("git-empty-add").h(28).flex_none().px(10).rounded(6).cursor_pointer().text_size(12)
        .text_color(t.muted).hover((style) => style.bg(t.hover)).on_click((_event, cx) => this.addFolder(cx))
        .child("Add repository…"));
    }
    if (this.missingRoots.length) {
      rows.push(h_flex().id("git-missing-roots").h(26).flex_none().px(10).gap(6).items_center().text_size(11).text_color(t.ansi1)
        .child(div().flex_1().min_w(0).truncate().child(`${this.missingRoots.length} saved folder(s) are missing`))
        .child(div().flex_none().cursor_pointer().text_color(t.muted).hover((style) => style.bg(t.hover))
          .on_click((_event, cx) => this.forgetMissing(cx)).child("Forget")));
    }
    return rows;
  }

  changeFileRow(repo, { file, name }, indent, t, cx) {
    const target = `${repo.root}/${file.path}`;
    const statusColor = file.letter === "A" ? t.ansi2 : file.letter === "D" || file.letter === "U" ? t.ansi1 : t.blocked;
    const selected = this.open?.key === repo.key && this.open?.path === file.path;
    return h_flex().id(`git-file-${repo.key}-${file.path}`).h(28).flex_none().pl(indent).pr(8).gap(6).items_center()
      .rounded(7).cursor_pointer().tooltip(file.path).when(selected, (row) => row.bg(t.selected))
      .hover((style) => style.bg(t.hover)).on_click((_event, cx) => this.pick(repo.key, file.path, cx))
      .when(canOpenExplorer(target, repo.on), (row) => row.on_mouse_down("right", (_event, cx) => {
        cx.stop_propagation();
        explorerMenu(target, file.letter === "D" ? "parent" : "file");
      }))
      .child(div().w(14).flex_none().text_size(11).text_color(statusColor).child(file.letter))
      .when(file.staged, (row) => row.child(div().size(5).flex_none().rounded(3).bg(t.accent).tooltip("Staged")))
      .child(div().flex_1().min_w(0).truncate().child(name))
      .when(file.kind === "?" && file.add > 0, (row) => row.child(div().text_size(11).text_color(t.ansi2).child(`+${file.add}`)))
      .when(file.addS > 0, (row) => row.child(div().text_size(11).text_color(t.ansi2).child(`+${file.addS}`)))
      .when(file.delS > 0, (row) => row.child(div().text_size(11).text_color(t.ansi1).child(`−${file.delS}`)))
      .when(file.addU > 0, (row) => row.child(div().text_size(11).text_color(t.ansi2).child(`+${file.addU}`)))
      .when(file.delU > 0, (row) => row.child(div().text_size(11).text_color(t.ansi1).child(`−${file.delU}`)));
  }

  previewToolbar(t, repo, file, cx) {
    const modes = compares(file);
    const showingMarkdown = markdownPath(file.path) && this.markdown;
    const findLabel = this.find.open ? "Close find (Esc)" : showingMarkdown ? "Find in preview (Ctrl+F)" : "Find in diff (Ctrl+F)";
    return h_flex().flex_none().h(29).px(8).gap(4).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).tooltip(`${repo.name} / ${file.path}`)
        .child(`${repo.name} / ${file.path}`))
      .when(modes.length > 1, (el) => el
        .child(this.segment("git-compare-staged", "Staged", this.compare === "staged", () => {
          this.compare = "staged";
          this.reloadPreview(cx);
        }, t))
        .child(this.segment("git-compare-unstaged", "Working", this.compare === "unstaged", () => {
          this.compare = "unstaged";
          this.reloadPreview(cx);
        }, t)))
      .when(file.unstaged, (el) => el.child(action("git-stage-file", "workspace-chrome/plus", "Stage file", false, t, () => this.stageSelection(cx))))
      .when(file.staged, (el) => el.child(action("git-unstage-file", "workspace-chrome/minus", "Unstage file", false, t, () => this.unstageSelection(cx))))
      .when(markdownPath(file.path), (el) => el
        .child(action("git-show-diff", "workspace-chrome/git-compare", "Diff", !this.markdown, t, () => this.showMarkdown(false, cx)))
        .child(action("git-show-markdown", "workspace-chrome/file-text", "Markdown preview", this.markdown, t, () => this.showMarkdown(true, cx))))
      .child(action("git-find", "workspace-chrome/search", findLabel, this.find.open, t, () => this.find.toggle(cx)))
      .when(!showingMarkdown, (el) => el.child(action("git-wrap", "changes-readable/word-wrap",
        this.wrap ? "Turn off word wrap" : "Turn on word wrap", this.wrap, t, () => {
          this.wrap = !this.wrap;
          this.diff.selectedRows.clear();
          localStorage.setItem("diff.wrap", String(this.wrap));
          cx.notify();
        })));
  }

  previewBody(t, size) {
    const selection = this.open;
    if (!selection) return div();
    if (imagePath(selection.path)) {
      if (this.image?.source) return this.imageViewport.render(this.image.source, t);
      return div().p(12).text_color(t.muted).child(this.image?.error ?? "Loading image…");
    }
    if (markdownPath(selection.path) && this.markdown) {
      if (this.preview?.text) {
        const text = this.preview.text + (this.preview.truncated ? "\n\n_… (preview truncated)_" : "");
        const view = TextView.markdown(`git-markdown-${JSON.stringify([selection.key, selection.path])}`, text)
          .size_full().raw_html(false).selectable(true).scrollable(true)
          .on_selection_change((content, cx) => {
            if (content?.text) cx.write_to_clipboard(content.text);
          });
        return div().size_full().p(12).child(this.find.highlight(view, this.preview.text, t));
      }
      return div().p(12).text_color(t.muted)
        .child(this.preview?.error ?? (this.preview ? "Empty Markdown file" : "Loading Markdown…"));
    }
    if (!this.diff.rows.length) return div();
    const id = `git-diff-${JSON.stringify([selection.key, selection.path, this.compare, this.wrap])}`;
    return this.diff.render(id, this.find, t, size, this.wrap);
  }

  branchRow(group, branch, t, cx) {
    const name = branch.name;
    return h_flex().id(`git-branch-${group}-${name}`).h(22).flex_none().gap(6).items_center()
      .pl(group === "local" ? 20 : 28).pr(8).rounded(5).cursor_pointer().tooltip(`Show the log of ${name}`)
      .hover((style) => style.bg(t.hover)).on_click(() => this.setBranchRef(name, cx))
      .child(svg("mods/workspace-chrome/git-branch.svg").size(11).flex_none().text_color(t.muted))
      .child(div().min_w(0).truncate().text_size(11).child(name))
      .when(Boolean(branch.current), (el) => el.child(div().text_size(10).text_color(t.accent).child("HEAD")));
  }

  historyBody(t, cx) {
    const history = this.history, repo = this.historyRepo();
    if (!repo) return div().p(10).text_color(t.dim).child("No Git repository");
    const rows = history.commits.map((commit) => {
      const selected = history.selected?.hash === commit.hash;
      return h_flex().id(`git-commit-${commit.hash}`).h(26).flex_none().px(8).gap(8).items_center().rounded(6)
        .cursor_pointer().tooltip(`${commit.short} · ${commit.author} · ${commit.date}`)
        .when(selected, (row) => row.bg(t.selected)).hover((style) => style.bg(t.hover))
        .on_click((_event, cx) => this.selectCommit(commit, cx))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(commit.short))
        .child(div().flex_1().min_w(0).truncate().text_size(12).child(commit.subject));
    });
    const detail = history.detail, branches = history.branches, detailRows = [];
    if (!history.selected) {
      detailRows.push(div().p(10).text_color(t.dim).child("Select a commit to see the branches that contain it"));
    } else if (!detail) {
      detailRows.push(div().p(10).text_color(t.dim).child("Loading commit…"));
    } else {
      const lines = detail.body.split("\n");
      detailRows.push(h_flex().flex_none().px(12).pt(10).gap(8).items_start()
        .child(div().flex_1().min_w(0).text_size(13).font_medium().child(lines[0] || history.selected.subject)));
      detailRows.push(div().flex_none().px(12).pt(4).text_size(11).text_color(t.muted)
        .child(`${detail.author} · ${detail.date} · ${history.selected.short}`));
      if (lines.length > 1) {
        detailRows.push(div().flex_none().px(12).pt(6).text_size(12).text_color(t.muted)
          .child(lines.slice(1).join("\n").trim()));
      }
      detailRows.push(div().flex_none().px(12).pt(10).text_size(11).text_color(t.dim).child("Branches containing this commit"));
      if (!branches) detailRows.push(div().px(12).pt(4).text_size(11).text_color(t.dim).child("Checking…"));
      else if (!branches.local.length && !branches.remote.length) detailRows.push(div().px(12).pt(4).text_size(11).text_color(t.dim).child("None"));
      else {
        for (const branch of branches.local) detailRows.push(this.branchRow("local", branch, t, cx));
        for (const group of branches.remote) {
          detailRows.push(div().flex_none().pl(20).pt(6).text_size(10).text_color(t.dim).child(group.name));
          for (const branch of group.branches) detailRows.push(this.branchRow(group.name, branch, t, cx));
        }
      }
      if (history.tags.length) {
        detailRows.push(div().flex_none().px(12).pt(10).text_size(11).text_color(t.dim).child("Tags"));
        for (const tag of history.tags) detailRows.push(div().pl(20).py(2).text_size(11).text_color(t.muted).child(tag));
      }
    }
    return v_resizable("git-history-split").flex_1().min_h(0).w_full()
      .child(resizable_panel().size(200).size_range(44)
        .child(v_flex().size_full().min_h(0).overflow_hidden()
          .child(div().flex_none().px(8).py(4).text_size(11).text_color(t.muted)
            .child(`${repo.name} · ${history.ref ?? "HEAD"}${history.loading ? " · loading…" : ""}`))
          .child(div().flex_1().min_h(0).relative()
            .child(v_flex().id("git-commit-list").absolute().inset_0().overflow_y_scroll().p(6).children(rows)
              .when(!rows.length, (el) => el.child(div().p(8).text_color(t.dim)
                .child(history.error ?? (history.loading ? "Loading commits…" : "No commits")))))
            .child(Scrollbar.vertical("git-commit-list").absolute().inset_0()))))
      .child(resizable_panel().size_range(64)
        .child(div().flex_1().min_h(0).relative()
          .child(v_flex().id("git-commit-detail").absolute().inset_0().overflow_y_scroll().children(detailRows))
          .child(Scrollbar.vertical("git-commit-detail").absolute().inset_0())));
  }

  filterChip(t, cx) {
    const current = this.filter && this.repoFor(this.filter);
    const chip = div().id("git-filter").h(22).max_w(150).flex_none().flex().items_center().gap(4).px(6).rounded(5)
      .cursor_pointer().hover((style) => style.bg(t.hover))
      .on_click((_event, cx) => { this.filterOpen = !this.filterOpen; cx.notify(); })
      .child(svg("mods/files/folder.svg").size(12).flex_none().text_color(t.dim))
      .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(current ? current.name : "All repositories"))
      .child(svg("mods/files/chevron-down.svg").size(10).flex_none().text_color(t.dim));
    return Popup.new("git-filter-menu", chip).anchor("top_left")
      .when(this.filterOpen, (el) => el.content(this.filterMenu(t, cx)));
  }

  filterMenu(t, cx) {
    const row = (id, label, active, onClick) => h_flex().id(id).h(26).flex_none().px(8).gap(6).items_center().rounded(5)
      .cursor_pointer().when(active, (el) => el.bg(t.selected)).hover((style) => style.bg(t.hover))
      .on_click(onClick).child(div().flex_1().min_w(0).truncate().child(label));
    return v_flex().id("git-filter-list").w(240).p(5).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
      .on_mouse_down_out((_event, cx) => { this.filterOpen = false; cx.notify(); })
      .child(row("git-filter-all", "All repositories", !this.filter, () => this.setFilter(null, cx)))
      .children(this.repos.map((repo) => row(`git-filter-${repo.key}`,
        `${repo.name} · ${this.status.get(repo.key)?.branch ?? ""}`, this.filter === repo.key,
        () => this.setFilter(repo.key, cx))))
      .child(div().h(1).bg(t.border).my(3))
      .when(!location().on, (el) => el.child(row("git-add-folder", "Add repository…", false, () => { this.filterOpen = false; this.addFolder(cx); })));
  }

  targetMenu(t, cx) {
    return v_flex().id("git-target-list").w(260).p(5).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
      .on_mouse_down_out((_event, cx) => { this.targetOpen = false; cx.notify(); })
      .children(this.repos.map((repo) => {
        const staged = stagedCount(this.status.get(repo.key));
        return h_flex().id(`git-target-${repo.key}`).h(26).flex_none().px(8).gap(6).items_center().rounded(5)
          .cursor_pointer().when(this.target === repo.key, (el) => el.bg(t.selected))
          .hover((style) => style.bg(t.hover)).on_click(() => this.pickTarget(repo.key, cx))
          .child(div().flex_1().min_w(0).truncate().child(`${repo.name} · ${this.status.get(repo.key)?.branch ?? ""}`))
          .child(div().flex_none().text_size(10).text_color(t.dim).child(staged ? `${staged} staged` : "clean"));
      }));
  }

  footer(t, cx) {
    const repo = this.repoFor(this.target), data = repo ? this.status.get(repo.key) : null;
    const staged = stagedCount(data);
    const enabled = Boolean(this.message.trim() && repo && staged && !this.busy && !this.loading);
    const chip = div().id("git-target").h(32).px(8).flex_none().max_w(150).flex().items_center().gap(4)
      .rounded(8).border_1().border_color(t.border).cursor_pointer().hover((style) => style.bg(t.hover))
      .tooltip(repo ? `${repo.root} · ${data?.branch ?? ""} · ${staged} staged` : "Choose a worktree")
      .on_click((_event, cx) => { this.targetOpen = !this.targetOpen; cx.notify(); })
      .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(repo ? `${repo.name} · ${data?.branch ?? ""}` : "Select worktree"))
      .child(svg("mods/files/chevron-down.svg").size(10).flex_none().text_color(t.dim));
    return v_flex().flex_none().px(10).pt(8).pb(10).gap(6).border_t(1).border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(Popup.new("git-target-menu", chip).anchor("bottom_left")
          .when(this.targetOpen, (el) => el.content(this.targetMenu(t, cx))))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
          .tooltip(repo ? repo.root : "Choose the worktree to commit")
          .child(repo ? (staged ? `${staged} staged` : "No staged changes") : "Add a repository first")))
      .child(h_flex().gap(8).items_center()
        .child(withInputPaste("commit-input", this, this.input,
          div().id("commit-message").w_full().h(32).px(10).flex().items_center().rounded(8)
            .border_1().border_color(this.typing ? t.accent : t.border).cursor_text()
            .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
            .child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)), t, "bottom_left").flex_1().min_w(0).w_auto())
        .child(div().id("git-commit").h(32).flex_none().px(10).flex().items_center().rounded(8)
          .bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12)
          .when(enabled, (el) => el.cursor_pointer()).on_click((_event, cx) => this.commit(cx))
          .child(this.busy ? "Working…" : staged ? `Commit ${staged}` : "Commit")));
  }

  changesBody(t, cx) {
    const size = settings().font_size;
    const repo = this.repoFor(this.open?.key), file = this.fileFor(this.open);
    return v_resizable("git-preview-split").flex_1().min_h(0).w_full()
      .child(resizable_panel().size(200).size_range(44)
        .child(div().flex_1().min_h(0).relative()
          .child(v_flex().id("git-list").absolute().inset_0().overflow_y_scroll().p(6).children(this.changeRows(t, cx))
            .when(this.truncatedScan, (el) => el.child(div().p(8).text_size(11).text_color(t.dim).child("Repository scan stopped at its depth or count limit"))))
          .child(Scrollbar.vertical("git-list").absolute().inset_0())))
      .child(resizable_panel().size_range(64)
        .child(v_flex().size_full().min_h(0).overflow_hidden()
          .when(Boolean(this.open && file), (el) => el.child(this.previewToolbar(t, repo, file, cx)))
          .when(this.find.open, (el) => el.child(this.find.render("git-find-bar", t)))
          .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
            .child(this.previewBody(t, size))
            .when(!this.open, (el) => el.child(div().absolute().top(6).px(12).text_size(11).text_color(t.dim)
              .child("Select a file to view its changes"))))));
  }

  render(cx) {
    if (key() !== this.spaceKey) this.refresh(cx, true);
    else this.tick(cx);
    const t = theme(), bare = props()?.bare === true;
    const panel = v_flex().id("changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((event, cx) => {
        if (event.key === "escape" && this.pasteOpen) {
          this.pasteOpen = false;
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (event.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      })
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(10).gap(6).items_center()
        .when(bare, (el) => el.text_size(12.5))
        .when(!bare, (el) => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).flex_none().child("Git"))
        .child(this.segment("git-mode-changes", "Changes", this.mode === "changes", () => this.setMode("changes", cx), t))
        .child(this.segment("git-mode-history", "History", this.mode === "history", () => this.setMode("history", cx), t))
        .child(div().flex_1())
        .child(this.filterChip(t, cx))
        .child(action("git-refresh", "workspace-chrome/spinner", "Refresh repositories", this.loading, t, (_event, cx) => {
          this.discoverAt = 0;
          this.history.at = 0;
          this.refresh(cx, true);
        }))
        .when(this.mode === "changes", (el) => el
          .child(action("git-expand-all", "files-explorer/expand-all", "Expand all folders", false, t, () => this.setFoldersExpanded(true, cx)))
          .child(action("git-collapse-all", "files-explorer/collapse-all", "Collapse all folders", false, t, () => this.setFoldersExpanded(false, cx)))))
      .child(this.mode === "changes" ? this.changesBody(t, cx) : this.historyBody(t, cx))
      .when(Boolean(this.note), (el) => el.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)))
      .when(this.mode === "changes", (el) => el.child(this.footer(t, cx)));
    return this.find.bind(panel, cx => this.find.show(cx));
  }
}
