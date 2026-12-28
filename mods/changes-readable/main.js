import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Popup, Scrollbar, TextView, v_resizable, resizable_panel } from "gpui-base";
import { spaces, readTextFile, watchFolder, theme, settings, window, layout, props, pickFolder } from "herdr";
import { ContentFind } from "./content-find.js";
import { DiffView } from "./diff-view.js";
import { withInputPaste } from "./input-paste.js";
import { canOpenExplorer, explorerMenu } from "./explorer-row.js";
import { imagePath, ImageViewport, loadImage } from "./image-preview.js";
import { loadImages, markdownBody } from "./markdown-body.js";
import { dirname, segments } from "./markdown-images.js";
import * as git from "./git.js";
import { discover, nativeWindows } from "./repo-discovery.js";

function location() {
  const space = spaces().find((entry) => entry.active);
  return { cwd: space?.folder, on: space?.machine ?? null, space: space?.id };
}
const key = () => JSON.stringify(location());
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const markdownPath = (path) => /\.(?:md|markdown|mdown|mkd)$/i.test(path ?? "");
const stagedCount = data => data?.staged ?? 0;
const optionalWorktree = repo => repo?.kind === "linked" && !repo.explicit;
const stageable = file => file.unstaged && !file.dir && !file.conflict;
const POLL_MS = 60000, WATCH_LIMIT = 8, STATUS_CONCURRENCY = 2, MAX_DIFF_LINES = 1500;
const shorten = (line) => line.length > 4000 ? `${line.slice(0, 4000)}… (line truncated)` : line;
const commitFileLabel = file => file.previous ? `${file.previous} → ${file.path}` : file.path;

// Keep only the first lines of a diff: exec returns up to 8 MiB and the view shows 1,500.
function diffLines(stdout, showRename = false) {
  const all = stdout.replace(/\r?\n$/, "").split(/\r?\n/, MAX_DIFF_LINES + 64);
  const first = all.findIndex(line => line.startsWith("@@"));
  if (first >= 0) return all.slice(first, first + MAX_DIFF_LINES);
  const summary = all.filter(line => line.startsWith("Binary files ")
    || (showRename && /^(?:similarity index |rename (?:from|to) )/.test(line)));
  return summary.length ? summary : ["No text diff available"];
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
}

function action(id, icon, label, active, t, onClick, size = 24, press = false, spin = false) {
  return div().id(id).size(size).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
    .accessibility_label(label).tooltip(label)
    .text_color(active ? t.foreground : t.muted).when(active, (el) => el.bg(t.selected))
    .hover((style) => style.bg(t.hover))
    .when(press, (el) => el.on_mouse_down("left", (event, cx) => { cx.stop_propagation(); onClick(event, cx); }))
    .when(!press, (el) => el.on_click((event, cx) => onClick(event, cx)))
    .child(svg(`mods/${icon}.svg`).size(size - 9).when(spin, (el) => el.spin(900)));
}

const escapeText = (text) => text.replace(/[!-\/:-@\[-`{-~]/g, "\\$&");
const hardBreaks = (text) => escapeText(text).replace(/\n/g, "  \n");

function readableText(id, text, t, size = 12, color) {
  return TextView.markdown(id, hardBreaks(text))
    .raw_html(false).selectable(true).w_full()
    .text_size(size).text_color(color ?? t.muted);
}

function buildTree(files) {
  const root = { path: "", name: "", folders: new Map(), files: [], count: 0 };
  for (const file of files) {
    const parts = file.path.split("/"), name = parts.pop();
    let folder = root;
    for (const part of parts) {
      if (!folder.folders.has(part)) {
        folder.folders.set(part, { path: folder.path ? `${folder.path}/${part}` : part, name: part, folders: new Map(), files: [] });
        root.count++; // Every folder of the worktree, so the header need not walk the tree per frame.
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
    this.diffSource = "";
    this.diffTarget = { select: (range) => this.diff.reveal(range) };
    this.historyDiff = new DiffView(cx);
    this.historyDiffTarget = { select: (range) => this.historyDiff.reveal(range) };
    this.find = new ContentFind(this.handle, cx);
    this.imageViewport = new ImageViewport();
    this.markdownImages = new Map();
    this.wrap = localStorage.getItem("diff.wrap") !== "false";
    this.historySearch = InputState.new({ placeholder: "Search commits" });
    this.historySearch.on("change", (_event, cx) => {
      this.historyQuery = this.historySearch.value();
      cx.notify();
    });
    this.filterInput = InputState.new({ placeholder: "Filter repositories" });
    this.filterInput.on("change", (_event, cx) => {
      this.filterQuery = this.filterInput.value();
      cx.notify();
    });
    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_event, cx) => {
      this.message = this.input.value();
      cx.notify();
    });
    this.input.on("submit", (_event, cx) => this.commit(cx));
    this.input.on("focus", (_event, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_event, cx) => { this.typing = false; this.saveDraft(); cx.notify(); });
    this.spaceViews = new Map();
    this.reset("", null);
    cx.timer.every(500, cx => this.tick(cx));
  }

  reset(spaceKey, space) {
    for (const watch of this.watchers?.values() ?? []) watch.pending?.cancel();
    if (this.space) this.spaceViews.set(this.space, {
      key: this.spaceKey, repos: this.repos, aliases: this.aliases, status: this.status,
      expandedRepos: this.expandedRepos, expandedFolders: this.expandedFolders,
      initialized: this.reposInitialized, filter: this.filter, target: this.target,
    });
    const live = new Set(spaces().map(entry => entry.id));
    for (const id of this.spaceViews.keys()) if (!live.has(id)) this.spaceViews.delete(id);
    const previous = this.spaceViews.get(space);
    const saved = previous?.key === spaceKey ? previous : null;
    this.spaceViews.delete(space);
    this.spaceKey = spaceKey;
    this.space = space ?? null;
    this.repos = saved?.repos ?? [];
    this.aliases = saved?.aliases ?? [];
    this.status = saved?.status ?? new Map();
    this.fileCache = new Map();
    this.refCache = new Map();
    this.rememberedRepo = localStorage.getItem(`git.historyRepo.${space}`) ?? null;
    this.visit = {};
    this.loading = false;
    this.manualRefresh = false;
    this.refreshAgain = false;
    this.discoverAt = 0;
    this.pending = new Set();
    this.due = new Map();
    this.watchers = new Map();
    this.historyToken = this.commitToken = this.refsToken = null;
    this.open = null;
    this.expandedFolders = saved?.expandedFolders ?? new Map();
    this.expandedRepos = saved?.expandedRepos ?? new Set();
    this.hoveredRepo = null;
    this.showLinked = localStorage.getItem(`git.linked.${space}`) === "true";
    this.reposInitialized = saved?.initialized ?? false;
    this.target = saved?.target ?? null;
    this.targetCheck = stagedCount(this.status.get(this.target)) ? this.target : null;
    this.message = "";
    this.input.set_value("");
    this.note = null;
    this.filter = saved?.filter ?? null;
    this.filterOpen = false;
    this.pasteOpen = false;
    this.filterQuery = "";
    this.filterInput?.set_value("");
    this.historyQuery = "";
    this.historySearch?.set_value("");
    this.targetOpen = false;
    this.previewToken = null;
    this.fileToken = null;
    this.preview = null;
    this.image = null;
    this.imageViewport.reset();
    this.missingRoots = [];
    this.truncatedScan = false;
    this.markdown = false;
    this.history = { commits: [], selected: null, files: null, file: null, tab: "files", branches: null, tags: [], ref: null, loading: false, error: null, at: 0, loadedRef: null };
    this.historyDiff.setLines([]);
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
    const tree = layout(), body = findNode(tree, "panel-body"), panel = findNode(tree, "panel");
    const shown = !props()?.bare || !body || (!panel?.hidden && body.active === "changes");
    const active = shown && window()?.active !== false;
    if (active && this.wasActive === false) this.due.clear();
    this.wasActive = active;
    if (key() !== this.spaceKey) {
      this.saveDraft();
      this.reset(key(), location().space);
    }
    const now = Date.now();
    if (active && now >= this.discoverAt) this.refresh(cx);
    const eligible = this.visibleRepos().filter(repo => this.expandedRepos.has(repo.key)
      && (repo.kind !== "submodule" || !repo.parent || this.filter === repo.key || this.expandedRepos.has(repo.parent)));
    const watchable = active && this.mode === "changes" ? eligible.filter(repo => !repo.on).slice(0, WATCH_LIMIT) : [];
    for (const [repoKey, watch] of this.watchers) {
      if (watchable.some(repo => repo.key === repoKey)) continue;
      this.watchers.delete(repoKey);
      watch.pending?.cancel();
    }
    for (const repo of watchable) this.watch(repo, cx);
    if (!active || this.busy) return;
    if (this.mode === "history") {
      if (this.historyRepo() && !this.history.at) this.loadHistory(cx);
      return;
    }
    const target = this.repoFor(this.targetCheck);
    if (target && !eligible.includes(target)) eligible.unshift(target);
    for (const repo of eligible) {
      if (this.pending.size >= STATUS_CONCURRENCY) break;
      if (this.pending.has(repo.key) || now < (this.due.get(repo.key) ?? 0)) continue;
      if (this.targetCheck === repo.key) this.targetCheck = null;
      this.scanRepo(repo, cx);
    }
  }

  refresh(cx, force = false) {
    const { cwd, on } = location();
    if (!cwd) {
      this.manualRefresh = false;
      return;
    }
    if (force) this.manualRefresh = true;
    if (this.loading) {
      if (force) this.refreshAgain = true;
      return;
    }
    const visit = this.visit;
    const current = () => this.visit === visit && key() === this.spaceKey;
    this.loading = true;
    this.discoverAt = Date.now() + 300000;
    if (force) {
      this.note = null;
      this.due.clear();
      this.refCache.clear();
      this.refsToken = null;
      this.history.branches = null;
      this.history.tags = [];
      this.history.refError = null;
      this.history.at = 0;
    }
    cx.spawn(async cx => {
      try {
        const found = await discover({ cwd, on, extra: git.addableRoots(this.space), force });
        if (current()) this.applyDiscovery(found, cx);
      } catch (error) {
        if (current()) {
          this.note = String(error.message ?? error);
          this.discoverAt = Date.now() + 60000;
        }
      } finally {
        if (current()) {
          this.loading = false;
          if (this.refreshAgain) {
            this.refreshAgain = false;
            this.refresh(cx, true);
          } else {
            this.manualRefresh = false;
            if (force && this.mode === "history") this.loadHistory(cx);
            this.tick(cx);
          }
          cx.notify();
        }
      }
    });
  }

  applyDiscovery(found, cx) {
    const previous = this.historyRepo()?.key;
    const keys = new Set(found.repos.map(repo => repo.key));
    this.repos = found.repos;
    this.aliases = found.aliases;
    this.missingRoots = found.missing;
    this.truncatedScan = found.truncated;
    if (this.filter && !keys.has(this.filter)) this.filter = null;
    if (this.historyRepo()?.key !== previous) this.clearHistorySelection();
    for (const state of [this.status, this.expandedRepos, this.expandedFolders]) {
      for (const repoKey of state.keys()) if (!keys.has(repoKey)) state.delete(repoKey);
    }
    if (this.open && !keys.has(this.open.key)) this.closePreview(cx);
    if (this.target && !keys.has(this.target)) { this.saveDraft(); this.target = null; this.loadDraft(); }
    const regular = this.repos.filter(repo => repo.kind !== "submodule" && !optionalWorktree(repo));
    if (!this.reposInitialized && regular.length) {
      this.reposInitialized = true;
      if (regular.length === 1) this.expandedRepos.add(regular[0].key);
      if (!this.target && regular.length === 1) { this.target = regular[0].key; this.loadDraft(); }
    }
  }

  scanRepo(repo, cx) {
    const visit = this.visit;
    const current = () => this.visit === visit && key() === this.spaceKey && this.repoFor(repo.key)?.root === repo.root;
    this.pending.add(repo.key);
    this.due.set(repo.key, Date.now() + POLL_MS);
    const root = repo.root.replace(/\/$/, "") + "/", windows = nativeWindows(repo.on);
    const norm = path => windows ? path.toLowerCase() : path;
    const nested = new Set([...this.repos.map(other => other.root), ...this.aliases]
      .filter(path => norm(path).startsWith(norm(root))).map(path => norm(path.slice(root.length))));
    cx.spawn(async cx => {
      try {
        const data = await git.readRepo(repo, nested, windows);
        if (!current()) return;
        this.status.set(repo.key, { ...data, tree: buildTree(data.files) });
        if (this.open?.key === repo.key) {
          const file = this.fileFor(this.open);
          if (!file) this.closePreview(cx);
          else this.reloadPreview(cx);
        }
      } catch (error) {
        if (current()) this.status.set(repo.key, { error: String(error.message ?? error), files: [] });
      } finally {
        if (this.visit === visit) {
          this.pending.delete(repo.key);
          this.tick(cx);
          cx.notify();
        }
      }
    });
  }

  watch(repo, cx) {
    if (this.watchers.has(repo.key)) return;
    const watch = {};
    this.watchers.set(repo.key, watch);
    cx.spawn(async cx => {
      while (this.watchers.get(repo.key) === watch) {
        try {
          watch.pending = watchFolder(repo.root);
          const paths = await watch.pending;
          if (this.watchers.get(repo.key) !== watch) break;
          if (paths.length) this.due.set(repo.key, Math.min(this.due.get(repo.key) ?? Infinity, Date.now() + 2000));
        } catch {
          await cx.sleep(POLL_MS);
        }
      }
    });
  }

  closePreview(cx) {
    this.open = null;
    this.preview = null;
    this.image = null;
    this.imageViewport.reset();
    if (this.mode === "changes") {
      this.setLines([]);
      this.find.hide();
      this.updateFindTarget();
    }
    cx.notify();
  }

  repoFor(repoKey) {
    return this.repos.find((repo) => repo.key === repoKey);
  }

  fileFor(selection) {
    return this.status.get(selection?.key)?.files.find((file) => file.path === selection.path);
  }

  shownRepos() {
    return this.showLinked ? this.repos : this.repos.filter(repo => !this.hiddenWorktree(repo));
  }

  hiddenWorktree(repo) {
    return optionalWorktree(repo) || (repo?.kind === "submodule" && !repo.explicit && optionalWorktree(this.repoFor(repo.parent)));
  }

  visibleRepos() {
    return this.filter ? this.shownRepos().filter(repo => repo.key === this.filter) : this.shownRepos();
  }

  historyRepo() {
    const visible = this.visibleRepos();
    if (this.filter) return visible[0] ?? null;
    return visible.find(repo => repo.key === this.rememberedRepo) ?? visible[0] ?? null;
  }

  clearHistorySelection() {
    this.historyToken = this.commitToken = this.refsToken = null;
    Object.assign(this.history, { ref: null, selected: null, files: null, tab: "files", branches: null, tags: [],
      commits: [], loading: false, error: null, refError: null, at: 0, loadedRef: null });
    this.closeHistoryFile();
  }

  toggleLinked(cx) {
    this.showLinked = !this.showLinked;
    localStorage.setItem(`git.linked.${this.space}`, String(this.showLinked));
    const hidden = repoKey => !this.showLinked && this.hiddenWorktree(this.repoFor(repoKey));
    if (hidden(this.filter)) this.setFilter(null, cx);
    else if (hidden(this.rememberedRepo)) this.clearHistorySelection();
    if (hidden(this.open?.key)) this.closePreview(cx);
    if (hidden(this.target)) this.pickTarget(null, cx);
    this.tick(cx);
    cx.notify();
  }

  pick(repoKey, path, cx, focus = true) {
    if (this.open?.key === repoKey && this.open?.path === path) { this.closePreview(cx); return; }
    this.open = { key: repoKey, path };
    this.preview = null;
    this.image = null;
    this.imageViewport.reset();
    this.markdownImages.clear();
    this.setLines([]);
    if (focus && !this.find.open) this.handle.focus();
    this.reloadPreview(cx);
  }

  reloadPreview(cx) {
    const selection = this.open;
    if (!selection || this.mode !== "changes") return;
    const repo = this.repoFor(selection.key), file = this.fileFor(selection);
    if (!repo || !file || file.dir) return;
    const token = this.previewToken = {};
    const current = () => this.previewToken === token && this.open === selection && key() === this.spaceKey;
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
            const count = countLines(text);
            lines = [`@@ -0,0 +1,${count} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map((line) => `+${line}`)];
          }
        } else {
          const hasHead = Boolean(this.status.get(selection.key)?.hasHead);
          const result = await git.diff(repo, selection.path, { hasHead, staged: Boolean(file.staged) });
          if (result.code !== 0) throw new Error(result.stderr);
          lines = !result.stdout.trim() && hasHead && file.staged
            ? ["No working tree change · Commit will use this file's staged change"]
            : diffLines(result.stdout);
        }
        if (!current()) return;
        this.setLines(lines.slice(0, MAX_DIFF_LINES).map(shorten));
        if (this.markdown && markdownPath(selection.path)) await this.loadMarkdown(cx);
      } catch (error) {
        if (current()) this.note = `Cannot preview this diff: ${error.message ?? error}`;
      }
      cx.notify();
    });
  }

  setLines(lines) {
    const text = lines.join("\n").replace(/\r\n/g, "\n");
    if (text === this.diffSource) return;
    this.diffSource = text;
    this.diff.setLines(text ? text.split("\n") : []);
    if (this.mode === "changes") this.updateFindTarget();
  }

  async loadMarkdown(cx) {
    const selection = this.open, token = this.previewToken;
    const repo = this.repoFor(selection?.key), file = this.fileFor(selection);
    if (!repo || !file) return;
    let text = await readTextFile(`${repo.root}/${selection.path}`, { on: repo.on }).catch(() => null);
    if (text === null && file.letter === "D" && this.status.get(selection.key)?.hasHead) {
      const result = await git.show(repo, `HEAD:${selection.path}`).catch(() => null);
      if (result?.code === 0) text = result.stdout;
    }
    if (this.previewToken !== token || this.open !== selection || !this.markdown || key() !== this.spaceKey) return;
    const content = text === null ? null : text.replace(/\r\n/g, "\n").slice(0, 400000);
    this.preview = text === null || text.includes("\0")
      ? { error: "Cannot preview this Markdown file" }
      : { text: content, truncated: text.length > 400000,
          parts: segments(content, dirname(`${repo.root}/${selection.path}`)) };
    if (this.preview.parts) loadImages(this.preview.parts, this.markdownImages, repo.on, cx);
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
    if (this.mode === "history") {
      this.find.setTarget(this.history.file && this.historyDiff.rows.length ? this.historyDiff.text : undefined,
        this.historyDiffTarget);
      return;
    }
    if (this.markdown && markdownPath(this.open?.path)) this.find.setTarget(this.preview?.text);
    else this.find.setTarget(this.diff.rows.length ? this.diff.text : undefined, this.diffTarget);
  }

  folderPaths(repo) {
    const tree = this.status.get(repo.key)?.tree, paths = [];
    if (!tree) return paths;
    const pending = [tree];
    while (pending.length) {
      const folder = pending.pop();
      for (const child of folder.folders.values()) { paths.push(child.path); pending.push(child); }
    }
    return paths;
  }

  allFoldersOpen(repo) {
    const tree = this.status.get(repo.key)?.tree, open = this.expandedFolders.get(repo.key);
    if (!tree?.count || open?.size !== tree.count) return false;
    return this.folderPaths(repo).every(path => open.has(path));
  }

  toggleRepoFolders(repo, cx) {
    const paths = this.folderPaths(repo);
    if (!paths.length) return;
    if (this.allFoldersOpen(repo)) this.expandedFolders.delete(repo.key);
    else this.expandedFolders.set(repo.key, new Set(paths));
    cx.notify();
  }

  toggleFolder(repoKey, path, cx) {
    let folders = this.expandedFolders.get(repoKey);
    if (!folders) this.expandedFolders.set(repoKey, folders = new Set());
    if (!folders.delete(path)) folders.add(path);
    cx.notify();
  }

  setGroupsExpanded(expand, cx) {
    for (const repo of this.visibleRepos()) {
      if (expand) this.expandedFolders.delete(repo.key);
      if (expand && (repo.kind !== "submodule" || !repo.parent || this.filter === repo.key)) {
        this.expandedRepos.add(repo.key);
      } else {
        this.expandedRepos.delete(repo.key);
      }
    }
    this.tick(cx);
    cx.notify();
  }

  setMode(mode, cx) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.previewToken = null;
    this.pasteOpen = false;
    localStorage.setItem("git.mode", mode);
    this.find.hide();
    this.updateFindTarget();
    if (mode === "history") {
      this.loadCommitRefs(cx);
      this.loadHistory(cx);
    } else {
      this.setLines([]);
      this.due.clear();
      if (this.open) this.reloadPreview(cx);
    }
    cx.notify();
  }

  loadHistory(cx, force = false) {
    const repo = this.historyRepo();
    if (!repo) return;
    if (!force && this.history.at && Date.now() - this.history.at < 10000) return;
    const token = this.historyToken = {}, ref = this.history.ref;
    const sameRef = this.history.loadedRef === ref;
    this.history = { ...this.history, commits: sameRef ? this.history.commits : [],
      loading: true, error: null, at: Date.now(), loadedRef: ref };
    cx.spawn(async cx => {
      try {
        const commits = await git.log(repo, ref);
        if (this.historyToken !== token) return;
        this.history.commits = commits;
        // Nothing is picked on load: the list is the whole panel until a commit is clicked, and a
        // refresh keeps the pick (or drops it when that commit left the history).
        const current = this.history.selected?.hash;
        const next = current ? commits.find((entry) => entry.hash === current) ?? null : null;
        if (!next) {
          this.commitToken = this.refsToken = null;
          Object.assign(this.history, { selected: null, files: null, branches: null, tags: [] });
          this.closeHistoryFile();
        } else {
          this.history.selected = next; // Same commit, fresher body and author data.
          this.loadCommitRefs(cx);
        }
      } catch (error) {
        if (this.historyToken === token) this.history.error = String(error.message ?? error);
      } finally {
        if (this.historyToken === token) this.history.loading = false;
        cx.notify();
      }
    });
  }

  selectCommit(commit, cx) {
    const repo = this.historyRepo(), cacheKey = repo ? `${repo.key}\n${commit.hash}` : "";
    this.history.selected = commit;
    this.refsToken = null;
    this.closeHistoryFile();
    this.history.files = null;
    this.history.branches = null;
    this.history.tags = [];
    this.history.error = null;
    this.history.refError = null;
    this.loadCommitRefs(cx);
    const cachedFiles = this.fileCache.get(cacheKey);
    if (cachedFiles) this.history.files = cachedFiles;
    if (!repo || cachedFiles) { cx.notify(); return; }
    const token = this.commitToken = {};
    const current = () => this.commitToken === token && this.history.selected?.hash === commit.hash && key() === this.spaceKey;
    cx.spawn(async cx => {
      await cx.sleep(120); // A burst of clicks only pays for the last commit.
      if (!current()) return;
      try {
        const files = await git.commitFiles(repo, commit);
        if (!current()) return;
        this.fileCache.set(cacheKey, files);
        this.history.files = files;
      } catch (error) {
        if (current()) this.history.error = String(error.message ?? error);
      }
      cx.notify();
    });
    cx.notify();
  }

  loadCommitRefs(cx) {
    const repo = this.historyRepo(), history = this.history, commit = history.selected;
    if (this.mode !== "history" || history.tab !== "details" || !repo || !commit || this.refsToken || history.branches) return;
    const cacheKey = `${repo.key}\n${commit.hash}`, cached = this.refCache.get(cacheKey);
    if (cached) { history.branches = cached; history.tags = cached.tags; return; }
    const token = this.refsToken = {};
    const current = () => this.refsToken === token && key() === this.spaceKey;
    history.refError = null;
    cx.spawn(async cx => {
      await cx.sleep(120);
      if (!current()) return;
      try {
        const refs = await git.branchesContaining(repo, commit.hash);
        if (!current()) return;
        this.refCache.set(cacheKey, refs);
        this.history.branches = refs;
        this.history.tags = refs.tags;
      } catch (error) {
        if (current()) this.history.refError = String(error.message ?? error);
      } finally {
        if (current()) { this.refsToken = null; cx.notify(); }
      }
    });
  }

  closeHistoryFile() {
    this.fileToken = null;
    this.history.file = null;
    this.historyDiff.setLines([]);
    if (this.mode === "history") {
      this.find.hide();
      this.updateFindTarget();
    }
  }

  pickCommitFile(file, cx) {
    const commit = this.history.selected, repo = this.historyRepo();
    if (!commit || !repo) return;
    this.closeHistoryFile();
    this.history.file = file;
    const token = this.fileToken = {};
    cx.spawn(async cx => {
      let lines;
      try {
        const result = await git.commitFileDiff(repo, commit, file.path, file.previous);
        if (result.code !== 0) throw new Error(result.stderr);
        lines = diffLines(result.stdout, Boolean(file.previous));
      } catch (error) {
        lines = [`Cannot preview this diff: ${error.message ?? error}`];
      }
      if (this.fileToken !== token || key() !== this.spaceKey) return;
      this.historyDiff.setLines(lines.map(shorten));
      if (this.mode === "history") this.updateFindTarget();
      cx.notify();
    });
    cx.notify();
  }

  setBranchRef(name, cx) {
    this.clearHistorySelection();
    this.history.ref = name;
    this.loadHistory(cx, true);
    cx.notify();
  }

  setFilter(repoKey, cx) {
    if (repoKey !== this.filter) this.clearHistorySelection();
    this.filter = repoKey;
    this.filterOpen = false;
    if (repoKey) {
      this.expandedRepos.add(repoKey);
      this.rememberedRepo = repoKey;
      localStorage.setItem(`git.historyRepo.${this.space}`, repoKey);
    }
    if (this.open && repoKey && this.open.key !== repoKey) this.closePreview(cx);
    if (this.mode === "history") this.loadHistory(cx, true);
    cx.notify();
  }

  async mutate(repo, run, cx) {
    if (this.busy || key() !== this.spaceKey) return;
    const visit = this.visit;
    this.busy = true;
    this.note = null;
    cx.notify();
    try {
      const result = await run();
      if (result?.code !== 0) throw new Error((result.stderr || result.stdout || "").trim() || "git failed");
    } catch (error) {
      if (this.visit === visit) this.note = String(error.message ?? error);
    } finally {
      this.busy = false;
      if (this.visit === visit) {
        this.due.delete(repo.key);
        if (this.target === repo.key) this.targetCheck = repo.key;
      }
      this.tick(cx);
      cx.notify();
    }
  }

  stageSelection(cx) {
    const repo = this.repoFor(this.open?.key), file = this.fileFor(this.open);
    if (repo && file && stageable(file)) this.mutate(repo, () => git.stage(repo, file.path), cx);
  }

  unstageSelection(cx) {
    const repo = this.repoFor(this.open?.key), file = this.fileFor(this.open);
    if (repo && file?.staged && !file.conflict) this.mutate(repo, () => git.unstage(repo, file.path), cx);
  }

  commit(cx) {
    const repo = this.repoFor(this.target), message = this.message.trim();
    if (!repo || !message || this.busy || key() !== this.spaceKey || !stagedCount(this.status.get(repo.key))) return;
    const visit = this.visit, spaceId = this.space;
    this.busy = true;
    this.note = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        if (git.revisionChanged(this.status.get(repo.key), await git.head(repo).catch(() => null))) {
          this.note = "Branch or HEAD changed since the panel last checked · it was refreshed, so review and commit again.";
          this.due.delete(repo.key);
          if (this.target === repo.key) this.targetCheck = repo.key;
          return;
        }
        const result = await git.commit(repo, message);
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || "").trim() || "git commit failed");
        let cleared = false;
        if (this.visit === visit && this.target === repo.key && this.message.trim() === message) {
          this.message = "";
          this.input.set_value("");
          cleared = true;
        }
        if (cleared) {
          const all = this.drafts(), space = all[spaceId] ?? {};
          delete space[repo.key];
          localStorage.setItem("git.drafts", JSON.stringify(all));
        }
      } catch (error) {
        if (this.visit === visit) this.note = String(error.message ?? error);
      } finally {
        this.busy = false;
        if (this.visit === visit) {
          this.due.delete(repo.key);
          if (this.target === repo.key) this.targetCheck = repo.key;
        }
        this.tick(cx);
        cx.notify();
      }
    });
  }

  pickTarget(repoKey, cx) {
    this.saveDraft();
    this.target = this.targetCheck = repoKey;
    if (repoKey) this.due.delete(repoKey);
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

  modeButton(id, label, mode, t, cx) {
    const active = this.mode === mode;
    return div().id(id).h(20).px(6).flex_none().flex().items_center().rounded(4).text_size(11).cursor_pointer()
      .bg(active ? t.selected : t.raised).text_color(active ? t.foreground : t.muted)
      .hover((style) => style.bg(t.hover))
      .on_mouse_down("left", (_event, cx) => { cx.stop_propagation(); this.setMode(mode, cx); })
      .child(label);
  }

  repoHeader(repo, indent, t, cx) {
    const data = this.status.get(repo.key), files = data?.files ?? [];
    const closed = !this.expandedRepos.has(repo.key), staged = stagedCount(data);
    const canStage = !closed && !data?.limited && files.some(stageable);
    return h_flex().id(`git-repo-${repo.key}`).h(30).flex_none().pl(6 + indent).pr(6).gap(6).items_center().rounded(6)
      .cursor_pointer().tooltip(repo.root).accessibility_label(`${closed ? "Expand" : "Collapse"} ${repo.name}`)
      .hover(style => style.bg(t.hover)).on_click((_event, cx) => {
        if (!this.expandedRepos.delete(repo.key)) {
          this.expandedRepos.add(repo.key);
          this.due.delete(repo.key);
        }
        this.tick(cx);
        cx.notify();
      })
      .on_hover((hovered, cx) => {
        if (hovered === (this.hoveredRepo === repo.key)) return;
        this.hoveredRepo = hovered ? repo.key : null;
        cx.notify();
      })
      .child(svg(`mods/files/chevron-${closed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
      .child(svg(repo.kind === "submodule" ? "mods/workspace-chrome/layers.svg" : "mods/workspace-chrome/git-branch.svg")
        .size(13).flex_none().text_color(t.muted))
      .child(div().min_w(0).truncate().font_medium().child(repo.name))
      .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(data?.branch ?? repo.branch))
      .child(div().flex_1())
      .when(!closed && Boolean(data && !data.error), el => el.child(div().flex_none().text_size(11).text_color(t.dim)
        .child(String(data.total))))
      .when(canStage,
        el => el.child(action(`git-stage-all-${repo.key}`, "workspace-chrome/plus", "Stage files in this worktree", false, t,
          (_event, cx) => {
            cx.stop_propagation();
            this.mutate(repo, () => git.stageAll(repo, files.filter(stageable).map(file => file.path)), cx);
          }, 22)))
      .when(!closed && this.hoveredRepo === repo.key,
        el => el.child(action(`git-repo-folders-${repo.key}`,
          this.allFoldersOpen(repo) ? "files-explorer/collapse-all" : "files-explorer/expand-all",
          this.allFoldersOpen(repo) ? "Collapse this worktree's folders" : "Expand this worktree's folders", false, t,
          (_event, cx) => { cx.stop_propagation(); this.toggleRepoFolders(repo, cx); }, 22)))
      .when(!closed && staged > 0,
        el => el.child(action(`git-unstage-all-${repo.key}`, "workspace-chrome/minus", "Unstage all changes in this worktree", false, t,
          (_event, cx) => { cx.stop_propagation(); this.mutate(repo, () => git.unstageAll(repo), cx); }, 22)));
  }

  repoBody(repo, indent, t, cx) {
    const rows = [], data = this.status.get(repo.key), files = data?.files ?? [];
    if (!files.length || data?.limited) {
      const label = data?.error ?? (data?.limited ? "Showing the first 1,000 changes" : data ? "No uncommitted changes" : "Checking changes…");
      rows.push(div().flex_none().px(24 + indent).py(4).tooltip(label)
        .child(readableText(`git-repo-status-${repo.key}`, label, t, 11, data?.error ? t.ansi1 : t.dim)));
    }
    const stack = data?.tree ? [{ folder: data.tree, depth: -1 }] : [];
    while (stack.length) {
      const { folder, depth } = stack.pop();
      if (folder.path) {
        const id = `${repo.key}\u0000${folder.path}`, expanded = this.expandedFolders.get(repo.key)?.has(folder.path);
        rows.push(h_flex().id(`git-folder-${id}`).h(28).flex_none()
          .pl(24 + indent + Math.min(depth, 8) * 16).pr(8).gap(7).items_center().rounded(7).cursor_pointer()
          .hover((style) => style.bg(t.hover)).tooltip(folder.path)
          .accessibility_label(`${expanded ? "Collapse" : "Expand"} ${folder.path}`)
          .on_click((_event, cx) => this.toggleFolder(repo.key, folder.path, cx))
          .child(svg(`mods/files/chevron-${expanded ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
          .child(svg("mods/files/folder.svg").size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().child(folder.name)));
        if (!expanded) continue;
      }
      const fileIndent = 43 + indent + Math.min(depth + 1, 8) * 16;
      for (const entry of folder.files) rows.push(this.changeFileRow(repo, entry, fileIndent, t, cx));
      for (const child of [...folder.folders.values()].reverse()) stack.push({ folder: child, depth: depth + 1 });
    }
    return rows;
  }

  submoduleRows(repo, t, cx) {
    const rows = [];
    for (const sub of this.repos.filter(entry => entry.kind === "submodule" && entry.parent === repo.key)) {
      rows.push(this.repoHeader(sub, 16, t, cx));
      if (this.expandedRepos.has(sub.key)) rows.push(...this.repoBody(sub, 16, t, cx));
    }
    return rows;
  }

  changeRows(t, cx) {
    const rows = [];
    let roots = this.visibleRepos().filter(repo => repo.kind !== "submodule");
    if (!roots.length) roots = this.visibleRepos(); // Filtered straight to a submodule.
    for (const repo of roots) {
      rows.push(this.repoHeader(repo, 0, t, cx));
      if (repo.kind === "submodule") {
        if (this.expandedRepos.has(repo.key)) rows.push(...this.repoBody(repo, 0, t, cx));
        continue;
      }
      if (this.expandedRepos.has(repo.key)) {
        rows.push(...this.repoBody(repo, 0, t, cx), ...this.submoduleRows(repo, t, cx));
      }
    }
    if (!rows.length && !this.repos.length) {
      rows.push(h_flex().h(28).flex_none().px(10).items_center()
        .child(readableText("git-no-repositories", this.loading ? "Finding repositories…" : "No Git repositories", t, 13, t.dim)));
      rows.push(div().id("git-empty-add").h(28).flex_none().px(10).rounded(6).cursor_pointer().text_size(12)
        .text_color(t.muted).hover((style) => style.bg(t.hover)).on_click((_event, cx) => this.addFolder(cx))
        .child("Add repository…"));
    }
    if (this.missingRoots.length) {
      rows.push(h_flex().id("git-missing-roots").h(26).flex_none().px(10).gap(6).items_center().text_size(11).text_color(t.ansi1)
        .child(div().flex_1().min_w(0).truncate()
          .child(readableText("git-missing-roots-status", `${this.missingRoots.length} saved folder(s) are missing`, t, 11, t.ansi1)))
        .child(div().flex_none().cursor_pointer().text_color(t.muted).hover((style) => style.bg(t.hover))
          .on_click((_event, cx) => this.forgetMissing(cx)).child("Forget")));
    }
    const linked = this.repos.filter(optionalWorktree).length;
    if (linked && !this.filter) rows.unshift(div().id("git-linked-worktrees").h(28).flex_none().px(10).rounded(6)
      .cursor_pointer().text_size(12).text_color(t.muted).hover(style => style.bg(t.hover))
      .on_click((_event, cx) => this.toggleLinked(cx))
      .child(`${this.showLinked ? "Hide" : "Show"} linked worktrees (${linked})`));
    return rows;
  }

  changeFileRow(repo, { file, name }, indent, t, cx) {
    const target = `${repo.root}/${file.path}`;
    const statusColor = file.letter === "A" ? t.ansi2 : file.letter === "D" || file.letter === "U" ? t.ansi1 : t.blocked;
    const selected = this.open?.key === repo.key && this.open?.path === file.path;
    return h_flex().id(`git-file-${repo.key}-${file.path}`).h(28).flex_none().pl(indent).pr(8).gap(6).items_center()
      .rounded(7).cursor_pointer().tooltip(file.sub ? `${file.path} (submodule)` : file.path)
      .when(selected, (row) => row.bg(t.selected))
      .hover((style) => style.bg(t.hover)).on_click((_event, cx) => this.pick(repo.key, file.path, cx))
      .when(canOpenExplorer(target, repo.on), (row) => row.on_mouse_down("right", (_event, cx) => {
        cx.stop_propagation();
        explorerMenu(target, file.letter === "D" ? "parent" : "file");
      }))
      .child(div().w(14).flex_none().text_size(11).text_color(statusColor).child(file.letter))
      .when(file.staged, (row) => row.child(div().size(5).flex_none().rounded(3).bg(t.accent).tooltip("Staged")))
      .child(div().flex_1().min_w(0).truncate().child(name));
  }

  previewToolbar(t, repo, file, cx) {
    const showingMarkdown = markdownPath(file.path) && this.markdown;
    const findLabel = this.find.open ? "Close find (Esc)" : showingMarkdown ? "Find in preview (Ctrl+F)" : "Find in diff (Ctrl+F)";
    const label = `${repo.name} / ${file.path}`;
    return h_flex().flex_none().h(29).px(8).gap(4).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).overflow_hidden().tooltip(label)
        .child(readableText("git-changes-path", label, t, 11).truncate()))
      .when(stageable(file), (el) => el.child(action("git-stage-file", "workspace-chrome/plus", "Stage file", false, t, (_event, cx) => this.stageSelection(cx))))
      .when(file.staged && !file.conflict, (el) => el.child(action("git-unstage-file", "workspace-chrome/minus", "Unstage file", false, t, (_event, cx) => this.unstageSelection(cx))))
      .when(markdownPath(file.path), (el) => el
        .child(action("git-show-diff", "workspace-chrome/git-compare", "Diff", !this.markdown, t, (_event, cx) => this.showMarkdown(false, cx)))
        .child(action("git-show-markdown", "workspace-chrome/file-text", "Markdown preview", this.markdown, t, (_event, cx) => this.showMarkdown(true, cx))))
      .child(action("git-find", "workspace-chrome/search", findLabel, this.find.open, t, (_event, cx) => this.find.toggle(cx)))
      .when(!showingMarkdown, (el) => el.child(action("git-wrap", "changes-readable/word-wrap",
        this.wrap ? "Turn off word wrap" : "Turn on word wrap", this.wrap, t, (_event, cx) => {
          this.wrap = !this.wrap;
          this.diff.selectedRows.clear();
          localStorage.setItem("diff.wrap", String(this.wrap));
          cx.notify();
        })))
      .child(action("git-close-preview", "workspace-chrome/x", "Close preview", false, t, (_event, cx) => this.closePreview(cx)));
  }

  previewBody(t, size) {
    const selection = this.open;
    if (!selection) return div();
    if (this.fileFor(selection)?.dir) {
      return div().p(12).child(readableText("git-nested-repository-hint",
        "This folder is a separate Git repository. Its changes appear in their own group. Use Add repository… to include it if needed.", t));
    }
    if (imagePath(selection.path)) {
      if (this.image?.source) return this.imageViewport.render(this.image.source, t);
      return div().p(12).child(readableText("git-image-status", this.image?.error ?? "Loading image…", t, size));
    }
    if (markdownPath(selection.path) && this.markdown) {
      if (this.preview?.text) {
        const { truncated, parts } = this.preview;
        return v_flex().size_full().min_h(0).p(12).gap(10).overflow_y_scrollbar()
          .child(markdownBody(parts, t, {
            id: `git-markdown-${JSON.stringify([selection.key, selection.path])}`,
            find: this.find,
            onSelection: (content, cx) => { if (content?.text) cx.write_to_clipboard(content.text); },
          }))
          .when(truncated, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("Markdown preview truncated")));
      }
      return div().p(12).child(readableText("git-markdown-status",
        this.preview?.error ?? (this.preview ? "Empty Markdown file" : "Loading Markdown…"), t, size));
    }
    if (!this.diff.rows.length) return div().p(12).child(readableText("git-diff-loading", "Loading diff…", t, size));
    const id = `git-diff-${JSON.stringify([selection.key, selection.path, this.wrap])}`;
    return this.diff.render(id, this.find, t, size, this.wrap);
  }

  branchRow(group, branch, t) {
    const { name, ref } = branch;
    return h_flex().id(`git-branch-${group}-${name}`).h(22).flex_none().gap(6).items_center()
      .pl(group === "local" ? 20 : 28).pr(8).rounded(5).cursor_pointer().tooltip(`Show the log of ${name}`)
      .hover((style) => style.bg(t.hover)).on_click((_event, cx) => this.setBranchRef(ref, cx))
      .child(svg("mods/workspace-chrome/git-branch.svg").size(11).flex_none().text_color(t.muted))
      .child(div().min_w(0).truncate().text_size(11).child(name))
      .when(Boolean(branch.current), (el) => el.child(div().text_size(10).text_color(t.accent).child("HEAD")));
  }

  historyBody(t, cx) {
    const history = this.history, repo = this.historyRepo();
    if (!repo) return div().p(10).child(readableText("git-history-no-repo", "No Git repository", t, 13, t.dim));
    const query = this.historyQuery.trim().toLowerCase();
    const matches = history.commits.filter((commit) => !query
      || commit.subject.toLowerCase().includes(query) || commit.body.toLowerCase().includes(query) || commit.short.includes(query)
      || commit.hash.includes(query) || (commit.author ?? "").toLowerCase().includes(query));
    const selectedVisible = Boolean(history.selected) && (!query
      || matches.some((commit) => commit.hash === history.selected.hash));
    const rows = matches.map((commit) => {
      const selected = history.selected?.hash === commit.hash;
      return h_flex().id(`git-commit-${commit.hash}`).h(26).flex_none().px(8).gap(8).items_center().rounded(6)
        .cursor_pointer().tooltip(`${commit.short} · ${commit.author} · ${commit.authorDate}`
          + (commit.commitDate !== commit.authorDate ? ` · committed ${commit.commitDate}` : ""))
        .when(selected, (row) => row.bg(t.selected)).hover((style) => style.bg(t.hover))
        .on_click((_event, cx) => this.selectCommit(commit, cx))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(commit.short))
        .child(div().flex_1().min_w(0).truncate().text_size(12).child(commit.subject));
    });
    const branches = history.branches, files = history.files, detailRows = [];
    if (selectedVisible && !history.file && history.tab === "details") {
      const selected = history.selected;
      const rest = (selected.body ?? "").split("\n").slice(1).join("\n").trim();
      detailRows.push(div().flex_none().px(12).pt(10)
        .child(readableText(`git-commit-subject-${selected.hash}`, selected.subject, t, 13, t.foreground).font_medium()));
      detailRows.push(div().flex_none().px(12).pt(4)
        .child(readableText(`git-commit-meta-${selected.hash}`,
          `${selected.author} · ${selected.authorDate}${selected.commitDate !== selected.authorDate
            ? ` · committed ${selected.commitDate}` : ""} · ${selected.short}`, t, 11)));
      if (rest) detailRows.push(div().flex_none().px(12).pt(6)
        .child(readableText(`git-commit-body-${selected.hash}`, rest, t, 12)));
      if (history.error) detailRows.push(div().flex_none().px(12).pt(8)
        .child(readableText("git-commit-detail-error", history.error, t, 11, t.ansi1)));
      detailRows.push(div().flex_none().px(12).pt(10)
        .child(readableText("git-commit-branch-heading", "Branches containing this commit", t, 11, t.dim)));
      if (!branches || (!branches.local.length && !branches.remote.length)) detailRows.push(div().px(12).pt(4)
        .child(readableText("git-commit-branch-status", history.refError ?? (branches ? "None" : "Checking…"), t, 11, history.refError ? t.ansi1 : t.dim)));
      else {
        for (const branch of branches.local) detailRows.push(this.branchRow("local", branch, t));
        for (const group of branches.remote) {
          detailRows.push(div().flex_none().pl(20).pt(6)
            .child(readableText(`git-commit-remote-${group.name}`, group.name, t, 10, t.dim)));
          for (const branch of group.branches) detailRows.push(this.branchRow(group.name, branch, t));
        }
      }
      if (history.tags.length) {
        detailRows.push(div().flex_none().px(12).pt(10)
          .child(readableText("git-commit-tag-heading", "Tags", t, 11, t.dim)));
        for (const tag of history.tags) detailRows.push(div().pl(20).py(2)
          .child(readableText(`git-tag-${selected?.hash}-${tag}`, tag, t, 11)));
      }
    }
    const size = settings().font_size;
    const list = div().flex_1().min_h(0).relative()
      .child(v_flex().id("git-commit-list").absolute().inset_0().overflow_y_scroll().p(6).children(rows)
        .when(!rows.length, (el) => el.child(div().p(8)
          .child(readableText("git-history-empty",
            history.error ?? (history.loading ? "Loading commits…" : query ? "No commits match" : "No commits"), t, 13, t.dim)))))
      .child(Scrollbar.vertical("git-commit-list").absolute().inset_0());
    const heading = [
      div().flex_none().px(8).py(4).text_size(11).text_color(t.muted)
        .child(readableText("git-history-repo",
          `${repo.name} · ${history.ref?.replace(/^refs\/(heads|remotes)\//, "") ?? "HEAD"}${history.loading ? " · loading…" : ""}`, t, 11)),
      withInputPaste("git-commit-search-paste", this, this.historySearch,
        div().id("git-commit-search").h(28).flex_none().mx(6).mb(4).px(9).flex().items_center().rounded(7)
          .bg(t.hover).hover((style) => style.bg(t.selected)).cursor_text()
          .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
          .child(Input.new(this.historySearch).h_full().text_size(12).text_color(t.foreground)), t, "top_left"),
    ];
    // Nothing picked: the list is the whole panel, and closing a commit drops the split with it.
    if (!selectedVisible) return v_flex().flex_1().min_h(0).w_full().overflow_hidden()
      .children(heading).child(list);
    return v_resizable("git-history-split").flex_1().min_h(0).w_full()
      .child(resizable_panel().size(200).size_range(44)
        .child(v_flex().size_full().min_h(0).overflow_hidden().children(heading).child(list)))
      .child(resizable_panel().size_range(64)
        .child(v_flex().size_full().min_h(0).overflow_hidden()
          .when(Boolean(history.file), (el) => el.child(this.commitFileToolbar(t, cx)))
          .when(Boolean(history.file) && this.find.open, (el) => el.child(this.find.render("git-find-bar", t)))
          .when(!history.file, (el) => el.child(this.commitTabs(t, cx)))
          .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
            .when(selectedVisible && !history.file && history.tab === "files", (el) => el
              .child(v_flex().id("git-commit-files").absolute().inset_0().overflow_y_scroll().p(6)
                .children((files ?? []).map((file) => this.commitFileRow(file, t, cx)))
                .when(!files?.length, (list) => list.child(div().p(8)
                  .child(readableText("git-commit-files-status", files ? "No file changes" : history.error ?? "Checking files…", t, 11, history.error ? t.ansi1 : t.dim)))))
              .child(Scrollbar.vertical("git-commit-files").absolute().inset_0()))
            .when(selectedVisible && !history.file && history.tab === "details", (el) => el
              .child(v_flex().id("git-commit-detail").absolute().inset_0().overflow_y_scroll().children(detailRows))
              .child(Scrollbar.vertical("git-commit-detail").absolute().inset_0()))
            .when(selectedVisible && Boolean(history.file), (el) => el
              .child(this.historyDiff.rows.length
                ? this.historyDiff.render(`git-commit-diff-${JSON.stringify([repo.key, history.selected.hash, history.file.path, this.wrap])}`,
                  this.find, t, size, this.wrap)
                : div().p(12).child(readableText("git-commit-diff-loading", "Loading diff…", t, size)))))));
  }

  commitTabs(t, cx) {
    const files = this.history.files;
    return h_flex().flex_none().h(28).px(6).gap(4).items_center().border_b(1).border_color(t.border)
      .child(this.commitTab("git-commit-tab-files", files ? `Files (${files.length})` : "Files", "files", t, cx))
      .child(this.commitTab("git-commit-tab-details", "Details", "details", t, cx))
      .child(div().flex_1())
      .child(action("git-history-close", "workspace-chrome/x", "Close commit", false, t,
        (_event, cx) => this.closeCommitSelection(cx)));
  }

  // Close the commit's lower panel: the list takes the whole view again.
  closeCommitSelection(cx) {
    this.commitToken = this.refsToken = null;
    Object.assign(this.history, { selected: null, files: null, branches: null, tags: [] });
    this.closeHistoryFile();
    this.find.hide();
    cx.notify();
  }

  commitTab(id, label, tab, t, cx) {
    const active = this.history.tab === tab;
    return div().id(id).h(20).px(6).flex_none().flex().items_center().rounded(4).text_size(11).cursor_pointer()
      .bg(active ? t.selected : t.raised).text_color(active ? t.foreground : t.muted)
      .hover((style) => style.bg(t.hover))
      .on_click((_event, cx) => {
        this.history.tab = tab;
        this.loadCommitRefs(cx);
        cx.notify();
      })
      .child(label);
  }

  commitFileRow(file, t, cx) {
    const label = commitFileLabel(file);
    const color = file.letter === "A" ? t.ansi2 : file.letter === "D" || file.letter === "U" ? t.ansi1 : t.blocked;
    return h_flex().id(`git-commit-file-${file.path}`).h(24).flex_none().pl(20).pr(8).gap(6).items_center().rounded(5)
      .cursor_pointer().tooltip(label).hover((style) => style.bg(t.hover))
      .on_click((_event, cx) => this.pickCommitFile(file, cx))
      .child(div().w(12).flex_none().text_size(11).text_color(color).child(file.letter))
      .child(div().flex_1().min_w(0).truncate().text_size(11).child(label));
  }

  commitFileToolbar(t, cx) {
    const label = commitFileLabel(this.history.file);
    return h_flex().flex_none().h(29).px(8).gap(4).items_center().border_b(1).border_color(t.border)
      .child(div().id("git-commit-file-back").flex_none().px(4).rounded(4).cursor_pointer().text_color(t.muted)
        .hover((style) => style.bg(t.hover)).accessibility_label("Back to the commit").tooltip("Back to the commit")
        .on_click((_event, cx) => {
          this.closeHistoryFile();
          cx.notify();
        })
        .child("←"))
      .child(div().flex_1().min_w(0).overflow_hidden().tooltip(label)
        .child(readableText("git-history-path", label, t, 11).truncate()))
      .child(action("git-commit-find", "workspace-chrome/search",
        this.find.open ? "Close find (Esc)" : "Find in diff (Ctrl+F)", this.find.open, t,
        (_event, cx) => this.find.toggle(cx)))
      .child(action("git-commit-wrap", "changes-readable/word-wrap",
        this.wrap ? "Turn off word wrap" : "Turn on word wrap", this.wrap, t, (_event, cx) => {
          this.wrap = !this.wrap;
          this.historyDiff.selectedRows.clear();
          localStorage.setItem("diff.wrap", String(this.wrap));
          cx.notify();
        }))
      .child(action("git-history-close", "workspace-chrome/x", "Close commit", false, t,
        (_event, cx) => this.closeCommitSelection(cx)));
  }

  filterChip(t, cx) {
    const current = this.filter && this.repoFor(this.filter);
    const chip = div().id("git-filter").h(22).max_w(150).flex_none().flex().items_center().gap(4).px(6).rounded(5)
      .cursor_pointer().hover((style) => style.bg(t.hover))
      .on_click((_event, cx) => {
        this.filterOpen = !this.filterOpen;
        if (this.filterOpen) {
          this.filterQuery = "";
          this.filterInput.set_value("");
          this.filterInput.focus();
        }
        cx.notify();
      })
      .child(svg("mods/files/folder.svg").size(12).flex_none().text_color(t.dim))
      .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(current ? current.name : "All repositories"))
      .child(svg("mods/files/chevron-down.svg").size(10).flex_none().text_color(t.dim));
    return Popup.new("git-filter-menu", chip).anchor("top_left")
      .when(this.filterOpen, (el) => el.content(this.filterMenu(t, cx)));
  }

  filterMenu(t, cx) {
    const query = this.filterQuery.trim().toLowerCase();
    const repos = this.shownRepos().filter((repo) => !query
      || repo.name.toLowerCase().includes(query) || repo.root.toLowerCase().includes(query));
    const row = (id, label, active, onClick) => h_flex().id(id).h(26).flex_none().px(8).gap(6).items_center().rounded(5)
      .cursor_pointer().when(active, (el) => el.bg(t.selected)).hover((style) => style.bg(t.hover))
      .on_click((event, cx) => onClick(event, cx)).child(div().flex_1().min_w(0).truncate().child(label));
    return v_flex().id("git-filter-list").w(240).p(5).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
      .on_mouse_down_out((_event, cx) => { this.filterOpen = false; cx.notify(); })
      .child(div().id("git-filter-field").h(28).px(9).flex_none().flex().items_center().rounded(7)
        .bg(t.hover).hover((style) => style.bg(t.selected)).cursor_text()
        .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
        .child(Input.new(this.filterInput).h_full().text_size(12).text_color(t.foreground)))
      .child(v_flex().id("git-filter-rows").flex_1().min_h(0).max_h(300).overflow_y_scroll().pt(3)
        .child(row("git-filter-all", "All repositories", !this.filter, (_event, cx) => this.setFilter(null, cx)))
        .when(this.repos.some(optionalWorktree), el => el.child(row("git-filter-linked",
          this.showLinked ? "Hide linked worktrees" : "Show linked worktrees", false, (_event, cx) => this.toggleLinked(cx))))
        .children(repos.map((repo) => row(`git-filter-${repo.key}`,
          `${repo.name} · ${this.status.get(repo.key)?.branch ?? repo.branch}`, this.filter === repo.key,
          (_event, cx) => this.setFilter(repo.key, cx))))
        .when(query && !repos.length, (el) => el.child(div().px(8).py(6)
          .child(readableText("git-filter-empty", "No repositories match", t, 11, t.dim))))
        .child(div().h(1).bg(t.border).my(3))
        .when(!location().on, (el) => el.child(row("git-add-folder", "Add repository…", false,
          (_event, cx) => { this.filterOpen = false; this.addFolder(cx); }))));
  }

  targetMenu(t, cx) {
    return v_flex().id("git-target-list").w(260).max_h(360).overflow_y_scroll().p(5).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
      .on_mouse_down_out((_event, cx) => { this.targetOpen = false; cx.notify(); })
      .children(this.shownRepos().map((repo) => {
        const staged = stagedCount(this.status.get(repo.key));
        return h_flex().id(`git-target-${repo.key}`).h(26).flex_none().px(8).gap(6).items_center().rounded(5)
          .cursor_pointer().when(this.target === repo.key, (el) => el.bg(t.selected))
          .hover((style) => style.bg(t.hover)).on_click((_event, cx) => this.pickTarget(repo.key, cx))
          .child(div().flex_1().min_w(0).truncate().child(`${repo.name} · ${this.status.get(repo.key)?.branch ?? repo.branch}`))
          .child(div().flex_none().text_size(10).text_color(t.dim).child(staged ? `${staged} staged` : this.status.has(repo.key) ? "" : "Unchecked"));
      }));
  }

  footer(t, cx) {
    const repo = this.repoFor(this.target), data = repo ? this.status.get(repo.key) : null;
    const staged = stagedCount(data);
    const enabled = Boolean(this.message.trim() && repo && staged && !this.busy);
    const chip = div().id("git-target").h(32).px(8).flex_none().max_w(150).flex().items_center().gap(4)
      .rounded(8).border_1().border_color(t.border).cursor_pointer().hover((style) => style.bg(t.hover))
      .tooltip(repo ? `${repo.root} · ${data?.branch ?? repo.branch} · ${staged} staged` : "Choose a worktree")
      .on_click((_event, cx) => { this.targetOpen = !this.targetOpen; cx.notify(); })
      .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(repo ? `${repo.name} · ${data?.branch ?? repo.branch}` : "Select worktree"))
      .child(svg("mods/files/chevron-down.svg").size(10).flex_none().text_color(t.dim));
    return v_flex().flex_none().px(10).pt(8).pb(10).gap(6).border_t(1).border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(Popup.new("git-target-menu", chip).anchor("bottom_left")
          .when(this.targetOpen, (el) => el.content(this.targetMenu(t, cx))))
        .child(div().flex_1().min_w(0).overflow_hidden()
          .tooltip(repo ? repo.root : "Choose the worktree to commit")
          .child(readableText("git-commit-target-status",
            repo ? (staged ? `${staged} staged` : data ? "No staged changes" : "Checking changes…") : "Choose a commit target",
            t, 11, t.dim).truncate())))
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
    // Nothing selected: the list is the whole panel. Closing a preview leaves the split gone, not
    // an empty bottom half waiting for a click.
    const list = div().flex_1().min_h(0).relative()
      .child(v_flex().id("git-list").absolute().inset_0().overflow_y_scroll().p(6).children(this.changeRows(t, cx))
        .when(this.truncatedScan, (el) => el.child(div().p(8).child(readableText("git-scan-limit",
          "Scan stopped after 2,000 folders · add deeper repositories with Add repository…", t, 11, t.dim)))))
      .child(Scrollbar.vertical("git-list").absolute().inset_0());
    if (!this.open || !file) return list;
    return v_resizable("git-preview-split").flex_1().min_h(0).w_full()
      .child(resizable_panel().size(200).size_range(44).child(list))
      .child(resizable_panel().size_range(64)
        .child(v_flex().size_full().min_h(0).overflow_hidden()
          .child(this.previewToolbar(t, repo, file, cx))
          .when(this.find.open, (el) => el.child(this.find.render("git-find-bar", t)))
          .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
            .child(this.previewBody(t, size)))));
  }

  render(cx) {
    this.tick(cx);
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
        .child(this.modeButton("git-mode-changes", "Changes", "changes", t, cx))
        .child(this.modeButton("git-mode-history", "History", "history", t, cx))
        .child(div().flex_1())
        .child(this.filterChip(t, cx))
        .child(action("git-refresh", "agent-session-history/refresh",
          this.manualRefresh ? "Refreshing…" : "Refresh repositories", false, t, (_event, cx) => {
            this.refresh(cx, true);
            cx.notify();
          }, 24, false, this.manualRefresh))
        .when(this.mode === "changes", (el) => el
          .child(action("git-expand-all", "files-explorer/expand-all", "Expand one level", false, t, (_event, cx) => this.setGroupsExpanded(true, cx)))
          .child(action("git-collapse-all", "files-explorer/collapse-all", "Collapse all groups", false, t, (_event, cx) => this.setGroupsExpanded(false, cx)))))
      .child(this.mode === "changes" ? this.changesBody(t, cx) : this.historyBody(t, cx))
      .when(Boolean(this.note), (el) => el.child(div().flex_none().px(10).pb(8)
        .child(readableText("git-action-note", this.note, t, 11, t.ansi1))))
      .when(this.mode === "changes", (el) => el.child(this.footer(t, cx)));
    return this.find.bind(panel, cx => this.find.show(cx));
  }
}
