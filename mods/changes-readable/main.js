import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Popup, Scrollbar, ScrollHandle, TextView, v_resizable, resizable_panel, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { spaces, readTextFile, watchFolder, theme, settings, window, layout, props, pickFolder, layoutOptions, openOverlay, closeOverlay, run, shared, setShared } from "herdr";
import { ContentFind } from "./content-find.js";
import { DiffView } from "./diff-view.js";
import { withInputPaste } from "./input-paste.js";
import { displayPath, explorerMenu } from "./explorer-row.js";
import { imageCache, imagePath, ImageViewport, loadImage } from "./image-preview.js";
import { loadImages, markdownBody } from "./markdown-body.js";
import { dirname, markdownFindTarget, previewBlocks, segments } from "./markdown-images.js";
import * as git from "./git.js";
import { discover, nativeWindows } from "./repo-discovery.js";

function location() {
  const space = spaces().find((entry) => entry.active);
  return { cwd: space?.folder, on: space?.machine ?? null, space: space?.id };
}
const key = () => JSON.stringify(location());
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const markdownPath = (path) => /\.(?:md|markdown|mdown|mkd)$/i.test(path ?? "");
const svgPath = path => /\.svg$/i.test(path ?? "");
const imagePreview = selection => imagePath(selection?.path) && !selection.svgDiff;
const stagedCount = data => data?.staged ?? 0;
const optionalWorktree = repo => repo?.kind === "linked" && !repo.explicit;
const stageable = file => file.unstaged && !file.dir && !file.conflict;
const POLL_MS = 60000, WATCH_LIMIT = 8, STATUS_CONCURRENCY = 2, MAX_DIFF_LINES = 1500;
// History reads one page per repository: the merged list grows as the user scrolls. The same
// count caps a search, where it counts matches per repository, not commits looked at.
const HISTORY_PAGE = 60;
const REPO_TEXT_LEFT = 24, SUBMODULE_ICON_SPACE = 19;
const shorten = (line) => line.length > 4000 ? `${line.slice(0, 4000)}… (line truncated)` : line;
const commitFileLabel = file => file.previous ? `${file.previous} → ${file.path}` : file.path;
// Files, changes and commit files open in a popup centered on the Herdr window unless the layout
// option is off. A click reads layoutOptions() itself, so it uses the current value whatever the
// panel last rendered with.
// A popup's ↘ asks the panel to show the same file inline; shared says which.
const previewShared = "herdr-readable.git-preview";
// The popup is one full-window dialog overlay with a movable, resizable panel inside it.
// Presses outside the panel close it without reaching the view beneath; the title bar moves the
// panel and the corner grip resizes it, both as plain view state, so the box follows the pointer.
const POPUP_SIZE_KEY = "git.popup-size";
// The panel's offset from centered, in layout px (0, 0 is the middle).
const POPUP_AT_KEY = "git.popup-at";
const POPUP_WIDTH = 0.8, POPUP_HEIGHT = 0.86, POPUP_MIN_W = 520, POPUP_MIN_H = 360;
const popupZoom = () => Number(settings()?.zoom) || 1;
// A popup's markdown images take most of its height (minus the 34 px header and the body's
// padding), so a README reads like a page; the side panel keeps markdownBody's default cap.
const popupImageHeight = height => height
  ? Math.max(280, Math.round((height - 34 - 40) * 0.6)) : 280;
// Stored in layout px, the unit openOverlay and element styles both take. shared() is the only
// store every popup copy sees: localStorage is keyed by a copy's props, and each popup gets fresh
// props (its overlay id), so a size written there is never read back by the next popup.
const storedPopupSize = () => {
  const size = shared(POPUP_SIZE_KEY);
  return size?.w >= POPUP_MIN_W && size?.h >= POPUP_MIN_H ? size : null;
};
const storedPopupAt = () => {
  const at = shared(POPUP_AT_KEY);
  return Number.isFinite(at?.x) && Number.isFinite(at?.y) ? at : null;
};
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));
// The parts of a status file a popup needs to fetch the same diff the panel shows.
const popupFile = file => ({ path: file.path, kind: file.kind, letter: file.letter, staged: file.staged,
  unstaged: file.unstaged, conflict: file.conflict, dir: file.dir, sub: file.sub, previous: file.previous });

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

function action(id, icon, label, active, t, onClick, size = 24, press = false, spin = false, iconSize = size - 9) {
  return div().id(id).size(size).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
    .accessibility_label(label).tooltip(label)
    .text_color(active ? t.foreground : t.muted).when(active, (el) => el.bg(t.selected))
    .hover((style) => style.bg(t.hover))
    // A press on a window control is the control's, not a drag of the window.
    .on_mouse_down("left", (event, cx) => { cx.stop_propagation(); if (press) onClick(event, cx); })
    .when(!press, (el) => el.on_click((event, cx) => onClick(event, cx)))
    .child(svg(`mods/${icon}.svg`).size(iconSize).when(spin, (el) => el.spin(900)));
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

// The commits of several repositories in one list, newest first. A commit two
// repositories share (a linked worktree has its repository's history) is one.
function mergeCommits(list, extra) {
  const seen = new Set(list.map(commit => commit.hash));
  const merged = list.slice();
  for (const commit of extra) {
    if (seen.has(commit.hash)) continue;
    seen.add(commit.hash);
    merged.push(commit);
  }
  merged.sort((a, b) => ((b.commitTime ?? 0) - (a.commitTime ?? 0)) || b.commitDate.localeCompare(a.commitDate));
  return merged;
}

export default class Git extends View {
  init(_props, cx) {
    this.overlay = props()?.overlay ?? null;
    this.popupRequest = this.overlay ? props()?.popup ?? null : null;
    this.mode = this.popupRequest ? (this.popupRequest.mode === "history" ? "history" : "changes")
      : localStorage.getItem("git.mode") === "history" ? "history" : "changes";
    this.handle = cx.focus_handle();
    this.diff = new DiffView(cx);
    this.diffSource = "";
    this.diffTarget = { select: (range) => this.diff.reveal(range) };
    this.find = new ContentFind(this.handle, cx);
    this.imageViewport = new ImageViewport();
    this.markdownImages = new Map();
    this.markdownScroll = ScrollHandle.new();
    this.wrap = localStorage.getItem("diff.wrap") !== "false";
    this.historyDiff = new DiffView(cx);
    this.historyDiffTarget = { select: (range) => this.historyDiff.reveal(range) };
    if (this.popupRequest) {
      const request = this.popupRequest;
      // The panel's size and offset (layout px) and the overlay's measured box (layout px).
      this.popupSize = storedPopupSize();
      this.popupAt = storedPopupAt() ?? { x: 0, y: 0 };
      this.viewport = null;
      this.drag = null;
      this.wrap = request.wrap ?? this.wrap;
      this.spaceKey = key();
      this.repos = [{ ...request.repo, kind: "main" }];
      this.aliases = [];
      this.status = new Map([[request.repo.key, { files: [request.file], hasHead: Boolean(request.hasHead), branch: request.repo.branch ?? "" }]]);
      this.open = { key: request.repo.key, path: request.file.path, svgDiff: request.svgDiff };
      this.history = { commits: [], selected: request.commit ?? null, files: null, file: request.file, tab: "files", branches: null, tags: [], ref: null, loading: false, error: null, at: 0 };
      this.markdown = Boolean(request.markdown);
      this.preview = this.image = this.note = null;
      // The pictures the opener already had decoded (panel → popup) and one asked to open on top.
      this.markdownImages = new Map(Object.entries(request.images ?? {}));
      this.imageLayer = request.image ?? null;
      if (request.mode === "history") {
        this.loadPopupDiff(cx);
        if (this.markdown && markdownPath(request.file.path)) this.loadPopupMarkdown(cx);
      } else this.reloadPreview(cx);
      this.handle.focus();
      return;
    }
    this.historySearch = InputState.new({ placeholder: "Search commits" });
    // The search filters as you type, like the session search does. Each round asks every
    // repository and walks its history, so a pause in the typing settles it into one round.
    this.historySearch.on("change", (_event, cx) => {
      this.historyQuery = this.historySearch.value().trim();
      this.searchHistory(cx, 300);
    });
    this.historySearch.on("submit", (_event, cx) => {
      this.historyQuery = this.historySearch.value().trim();
      this.searchHistory(cx);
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
    this.commitScroll = VirtualListScrollHandle.new();
    this.spaceViews = new Map();
    this.reset("", null);
    this.previewRequest = shared(previewShared)?.id ?? null;
    cx.timer.every(500, cx => { this.tick(cx); this.maybeLoadMore(cx); });
  }

  // Open the large preview dialog over the whole window.
  popup(repo, request) {
    openOverlay({ mod: "changes-readable", kind: "dialog", frame: "none",
      width: 1, height: 1,
      props: { popup: { ...request, repo: { key: repo.key, root: repo.root, on: repo.on ?? null, name: repo.name, branch: repo.branch ?? null },
        wrap: this.wrap, images: imageCache(this.markdownImages) } } });
  }

  // A markdown image: the same popup, the picture over the file it came from. From the side panel
  // the popup is opened with the image on top; inside the popup the layer is just raised.
  showImageLayer(asset, title, cx) {
    if (this.popupRequest) {
      this.imageLayer = { ...asset, title };
      this.imageViewport.reset();
      cx?.notify();
      return;
    }
    const repo = this.repoFor(this.open?.key), file = this.fileFor(this.open);
    if (!repo || !file) return;
    this.popup(repo, { mode: "changes", file: popupFile(file),
      hasHead: Boolean(this.status.get(repo.key)?.hasHead), markdown: this.markdown, image: { ...asset, title } });
  }

  // The corner grip: a press starts a resize; the overlay's mouse move and release finish it.
  resizeGrip(t) {
    return div().id("git-popup-resize").absolute().bottom_0().right_0().size(16).cursor_nwse_resize()
      .on_mouse_down("left", (event, cx) => {
        cx.stop_propagation();
        const box = this.popupMetrics();
        if (!box) return;
        this.drag = { move: false, px: event.position.x, py: event.position.y, w: box.w, h: box.h };
      })
      // Two faint stripes: the usual resize corner.
      .child(div().absolute().bottom(3).right(3).w(9).h(1).bg(t.dim))
      .child(div().absolute().bottom(7).right(3).w(5).h(1).bg(t.dim));
  }

  // A click on a change opens the popup, unless the layout option asks for the side panel.
  openPreview(repo, file, cx, asPopup = layoutOptions().popup_views !== false) {
    if (!asPopup || file.dir) {
      this.pick(repo.key, file.path, cx);
      return;
    }
    this.popup(repo, { mode: "changes", file: popupFile(file),
      hasHead: Boolean(this.status.get(repo.key)?.hasHead), markdown: markdownPath(file.path) && this.markdown,
      svgDiff: svgPath(file.path) && this.open?.path === file.path && this.open.key === repo.key && this.open.svgDiff });
  }

  // A click on a History file opens the same popup, showing that commit's diff.
  openCommitPreview(repo, commit, file, cx, asPopup = layoutOptions().popup_views !== false) {
    if (!asPopup) {
      this.pickCommitFile(file, cx);
      return;
    }
    this.popup(repo, { mode: "history", commit, file });
  }

  // A popup's own diff fetch: the panel's status refresh never runs here.
  loadPopupDiff(cx) {
    const request = this.popupRequest, repo = this.repos[0], token = this.fileToken = {};
    cx.spawn(async cx => {
      let lines;
      try {
        const result = await git.commitFileDiff(repo, request.commit, request.file.path, request.file.previous);
        if (result.code !== 0) throw new Error(result.stderr);
        lines = diffLines(result.stdout, Boolean(request.file.previous));
      } catch (error) {
        lines = [`Cannot preview this diff: ${error.message ?? error}`];
      }
      if (this.fileToken !== token) return;
      this.historyDiff.setLines(lines.map(shorten));
      this.updateFindTarget();
      cx.notify();
    });
  }

  // The History popup's Markdown is the file as that commit has it, not the worktree's copy.
  loadPopupMarkdown(cx) {
    const request = this.popupRequest, repo = this.repos[0], path = request.file.path, token = this.markdownToken = {};
    cx.spawn(async cx => {
      const result = await git.show(repo, `${request.commit.hash}:${path}`).catch(() => null);
      if (this.markdownToken !== token || !this.markdown) return;
      const text = result?.code === 0 ? result.stdout : null;
      const content = text === null ? null : text.replace(/\r\n/g, "\n").slice(0, 400000);
      const parts = text === null || text.includes("\0") ? null : segments(content, dirname(`${repo.root}/${path}`));
      this.preview = !parts
        ? { error: "Cannot preview this Markdown file" }
        : { text: content, truncated: text.length > 400000, parts, blocks: previewBlocks(parts) };
      if (this.preview.parts) loadImages(this.preview.parts, this.markdownImages, repo.on, cx);
      this.updateFindTarget();
      cx.notify();
    });
  }

  // The popup's ↘: the same file, shown inline in the side panel. The click happens in a dialog the
  // panel's mod cannot see, so shared "herdr-readable.git-preview" carries the request; the panel
  // itself is shown from here, because a hidden panel's copy does not render (and so cannot see
  // the request) until something shows it.
  openInPanel() {
    const request = this.popupRequest;
    setShared(previewShared, { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, mode: this.mode,
      wrap: this.wrap, markdown: this.markdown, svgDiff: this.open?.svgDiff, repo: request.repo, file: request.file,
      commit: request.commit, hasHead: request.hasHead, images: imageCache(this.markdownImages) });
    run("layout.select", { stack: "panel-body", child: "changes" });
    run("layout.show", { id: "panel" });
    closeOverlay(this.overlay);
  }

  // A popup asked to show its file in the panel: the same view, wide. render() cannot focus,
  // blur or notify, so the hand-off runs as a task; a request no loaded repo can serve yet is
  // left unconsumed, and the render that follows the repository load retries it.
  acceptPreview(cx) {
    const request = shared(previewShared);
    if (!request || request.id === this.previewRequest) return;
    const repo = this.repoFor(request.repo.key);
    if (!repo || repo.root !== request.repo.root) return;
    this.previewRequest = request.id;
    cx.timer.after(0, cx => this.takePreview(request, cx));
  }

  takePreview(request, cx) {
    // The panel may have switched spaces between the click and this task.
    if (key() !== this.spaceKey) return;
    if (request.mode === "history") {
      // The popup's commit belongs to its repository: the scope drops the filter so that the
      // repository is in it, and the commit itself names the repository it came from.
      if (this.filter && this.filter !== request.repo.key) this.filter = null;
      if (this.mode !== "history") this.setMode("history", cx);
      this.selectCommit(request.commit, cx);
      this.pickCommitFile(request.file, cx);
    } else {
      if (this.mode !== "changes") this.setMode("changes", cx);
      if (this.filter && this.filter !== request.repo.key) this.filter = null;
      this.open = { key: request.repo.key, path: request.file.path, svgDiff: request.svgDiff };
      this.preview = this.image = null;
      this.imageViewport.reset();
      this.markdownImages = new Map(Object.entries(request.images ?? {}));
      this.setLines([]);
      this.markdown = Boolean(request.markdown);
      // reloadPreview loads the Markdown itself once `this.markdown` is set; showing it here
      // would fetch the same file a second time.
      this.reloadPreview(cx);
    }
    this.wrap = request.wrap ?? this.wrap;
    run("layout.select", { stack: "panel-body", child: "changes" });
    run("layout.show", { id: "panel" });
    this.handle.focus();
    cx.notify();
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
    this.visit = {};
    this.loading = false;
    this.manualRefresh = false;
    this.refreshAgain = false;
    this.discoverAt = 0;
    this.pending = new Set();
    this.rechecking = new Map();
    this.due = new Map();
    this.watchers = new Map();
    this.historyToken = this.commitToken = this.refsToken = this.searchToken = null;
    this.open = null;
    this.expandedFolders = saved?.expandedFolders ?? new Map();
    this.expandedRepos = saved?.expandedRepos ?? new Set();
    this.wrappedRepos = new Set();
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
    this.history = { commits: [], results: null, searching: false, selected: null, files: null, file: null,
      tab: "files", branches: null, tags: [], refs: new Map(), back: [], cursors: new Map(), done: new Set(),
      loading: false, error: null, at: 0, scope: null };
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
    const eligible = this.eligibleRepos();
    const watchable = active && this.mode === "changes" ? eligible.filter(repo => !repo.on).slice(0, WATCH_LIMIT) : [];
    for (const [repoKey, watch] of this.watchers) {
      if (watchable.some(repo => repo.key === repoKey)) continue;
      this.watchers.delete(repoKey);
      watch.pending?.cancel();
    }
    for (const repo of watchable) this.watch(repo, cx);
    if (!active || this.busy) return;
    if (this.mode === "history") {
      if (this.historyRepos().length && !this.history.at) this.loadHistory(cx);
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
    if (force) {
      this.manualRefresh = true;
      if (this.mode === "changes") {
        for (const repo of this.eligibleRepos()) this.rechecking.set(repo.key, "waiting");
      }
    }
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
    const previous = this.historyScope();
    const keys = new Set(found.repos.map(repo => repo.key));
    this.repos = found.repos;
    this.aliases = found.aliases;
    this.missingRoots = found.missing;
    this.truncatedScan = found.truncated;
    if (this.filter && !keys.has(this.filter)) this.filter = null;
    if (this.historyScope() !== previous) this.clearHistorySelection();
    for (const key of this.history.refs.keys()) if (!keys.has(key)) this.history.refs.delete(key);
    for (const state of [this.status, this.expandedRepos, this.expandedFolders, this.rechecking, this.wrappedRepos]) {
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
    if (this.rechecking.has(repo.key)) this.rechecking.set(repo.key, "scanning");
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
          if (this.rechecking.get(repo.key) === "scanning") this.rechecking.delete(repo.key);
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
          if (paths.length) {
            const soon = Date.now() + 2000;
            if ((this.due.get(repo.key) ?? 0) > soon) this.due.set(repo.key, soon);
          }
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

  eligibleRepos() {
    return this.visibleRepos().filter(repo => this.expandedRepos.has(repo.key)
      && (repo.kind !== "submodule" || !repo.parent || this.filter === repo.key || this.expandedRepos.has(repo.parent)));
  }

  // The repositories History shows: the filtered one, or every visible one merged.
  historyRepos() {
    return this.visibleRepos();
  }

  // The branch a repository's history starts from; HEAD until one is picked.
  historyRef(repo) {
    return this.history.refs.get(repo.key) ?? null;
  }

  // The scope of the history as one string: a change of scope reloads the list.
  historyScope() {
    return JSON.stringify(this.historyRepos().map(repo => [repo.key, this.historyRef(repo) ?? ""]));
  }

  clearHistorySelection() {
    this.historyToken = this.commitToken = this.refsToken = this.searchToken = null;
    Object.assign(this.history, { selected: null, files: null, tab: "files", branches: null, tags: [],
      commits: [], results: null, searching: false, loading: false, error: null, refError: null, at: 0, scope: null });
    this.closeHistoryFile();
  }

  toggleLinked(cx) {
    const scope = this.historyScope();
    this.showLinked = !this.showLinked;
    localStorage.setItem(`git.linked.${this.space}`, String(this.showLinked));
    const hidden = repoKey => !this.showLinked && this.hiddenWorktree(this.repoFor(repoKey));
    if (hidden(this.filter)) this.setFilter(null, cx);
    else if (this.historyScope() !== scope) this.clearHistorySelection();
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
    if (imagePreview(selection)) {
      this.find.hide();
      this.find.setTarget(undefined);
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
    const parts = text === null || text.includes("\0") ? null : segments(content, dirname(`${repo.root}/${selection.path}`));
    this.preview = !parts
      ? { error: "Cannot preview this Markdown file" }
      : { text: content, truncated: text.length > 400000, parts, blocks: previewBlocks(parts) };
    if (this.preview.parts) loadImages(this.preview.parts, this.markdownImages, repo.on, cx);
    this.updateFindTarget();
    cx.notify();
  }

  showMarkdown(show, cx) {
    this.markdown = show;
    if (!this.find.open) this.handle.focus();
    const path = this.popupRequest ? this.popupRequest.file.path : this.open?.path;
    if (show && markdownPath(path)) {
      this.preview = null;
      if (this.mode === "history") this.loadPopupMarkdown(cx);
      else cx.spawn(async cx => { await this.loadMarkdown(cx); cx.notify(); });
    }
    this.updateFindTarget();
    cx.notify();
  }

  updateFindTarget() {
    // A History popup can preview its commit's Markdown; the History panel only ever shows the diff.
    const file = this.popupRequest?.file ?? (this.mode === "changes" ? this.open : null);
    if (this.markdown && markdownPath(file?.path)) {
      const preview = this.preview;
      if (preview?.text) preview.findTarget ??= markdownFindTarget(preview, this.markdownScroll);
      this.find.setTarget(preview?.text, preview?.findTarget);
      return;
    }
    if (this.mode === "history") {
      this.find.setTarget(this.history.file && this.historyDiff.rows.length ? this.historyDiff.text : undefined,
        this.historyDiffTarget);
      return;
    }
    this.find.setTarget(this.diff.rows.length ? this.diff.text : undefined, this.diffTarget);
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
    const now = Date.now();
    for (const repo of this.visibleRepos()) {
      if (expand) this.expandedFolders.delete(repo.key);
      if (expand && (repo.kind !== "submodule" || !repo.parent || this.filter === repo.key)) {
        const wasClosed = !this.expandedRepos.has(repo.key);
        this.expandedRepos.add(repo.key);
        if (wasClosed) {
          if (this.pending.has(repo.key)) this.rechecking.set(repo.key, "scanning");
          else if (now >= (this.due.get(repo.key) ?? 0)) this.rechecking.set(repo.key, "waiting");
        }
      } else {
        this.expandedRepos.delete(repo.key);
        this.rechecking.delete(repo.key);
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

  // One page from every repository in scope, each commit tagged with the repository it came from.
  async loadHistoryPage(repos, cursors, done, grep = null) {
    const pages = await Promise.all(repos.map(async (repo) => {
      const from = cursors.get(repo.key) ?? 0;
      try {
        const commits = await git.log(repo, grep ? null : this.historyRef(repo), {
          limit: HISTORY_PAGE, skip: grep ? 0 : from, grep, all: Boolean(grep) });
        return { repo, commits: commits.map(commit => ({ ...commit, repoKey: repo.key })), from };
      } catch (error) {
        // A repository without a commit yet is not a failure.
        const text = String(error.message ?? error);
        return { repo, commits: [], from, error: /does not have any commits yet/.test(text) ? null : text };
      }
    }));
    const fresh = [];
    let error = null;
    for (const page of pages) {
      if (page.error && !error) error = page.error;
      if (grep) { fresh.push(...page.commits); continue; }
      cursors.set(page.repo.key, page.from + page.commits.length);
      if (page.commits.length < HISTORY_PAGE) done.add(page.repo.key); // A short page is the end.
      fresh.push(...page.commits);
    }
    return { commits: fresh, error };
  }

  // The first page of the history: every repository in scope, merged by date.
  loadHistory(cx, force = false) {
    const repos = this.historyRepos();
    if (!repos.length) return;
    if (!force && this.history.at && Date.now() - this.history.at < 10000) return;
    const token = this.historyToken = {}, scope = this.historyScope();
    const same = this.history.scope === scope;
    const cursors = new Map(), done = new Set();
    this.history = { ...this.history, commits: same ? this.history.commits : [], results: null,
      searching: false, loading: true, error: null, at: Date.now(), scope, cursors, done };
    cx.spawn(async cx => {
      try {
        const { commits, error } = await this.loadHistoryPage(repos, cursors, done);
        if (this.historyToken !== token) return;
        this.history.commits = mergeCommits([], commits);
        this.history.error = this.history.commits.length ? null : error;
        // Nothing is picked on load: the list is the whole panel until a commit is clicked, and a
        // refresh keeps the pick (or drops it when that commit left the history).
        const current = this.history.selected?.hash;
        const next = current ? this.history.commits.find((entry) => entry.hash === current) ?? null : null;
        if (!next && !this.history.file) {
          this.commitToken = this.refsToken = null;
          Object.assign(this.history, { selected: null, files: null, branches: null, tags: [] });
          this.closeHistoryFile();
        } else if (next) {
          this.history.selected = next; // Same commit, fresher body and author data.
          this.loadCommitRefs(cx);
        }
        if (this.historyQuery) this.searchHistory(cx);
      } catch (error) {
        if (this.historyToken === token) this.history.error = String(error.message ?? error);
      } finally {
        if (this.historyToken === token) this.history.loading = false;
        cx.notify();
      }
    });
  }

  // The next page of every repository that still has commits: the list grows as it is read.
  loadMoreHistory(cx) {
    if (this.history.loading || this.history.searching) return;
    const repos = this.historyRepos().filter(repo => !this.history.done.has(repo.key));
    if (!repos.length) return;
    const token = this.historyToken = {}, cursors = this.history.cursors, done = this.history.done;
    this.history.loading = true;
    cx.spawn(async cx => {
      try {
        const { commits, error } = await this.loadHistoryPage(repos, cursors, done);
        if (this.historyToken !== token) return;
        this.history.commits = mergeCommits(this.history.commits, commits);
        if (error && !this.history.commits.length) this.history.error = error;
      } catch (error) {
        if (this.historyToken === token) this.history.error = String(error.message ?? error);
      } finally {
        if (this.historyToken === token) this.history.loading = false;
        cx.notify();
      }
    });
  }

  // The commits that match the search, asked of every repository at once. A pause in the
  // typing settles it into one round; a round overtaken by a newer one is dropped.
  searchHistory(cx, delay = 0) {
    const query = this.historyQuery.trim();
    const token = this.searchToken = {};
    if (!query) {
      this.history.results = null;
      this.history.searching = false;
      cx.notify();
      return;
    }
    this.history.searching = true;
    cx.notify();
    cx.spawn(async cx => {
      if (delay) await cx.sleep(delay);
      if (this.searchToken !== token) return;
      try {
        const { commits, error } = await this.loadHistoryPage(this.historyRepos(), new Map(), new Set(), query);
        if (this.searchToken !== token) return;
        this.history.results = mergeCommits([], commits);
        this.history.error = this.history.results.length ? null : error;
      } catch (error) {
        if (this.searchToken === token) this.history.error = String(error.message ?? error);
      } finally {
        if (this.searchToken === token) this.history.searching = false;
        cx.notify();
      }
    });
  }

  // The commit list is at its end: the next page follows.
  maybeLoadMore(cx) {
    if (this.mode !== "history" || this.wasActive === false) return;
    if (this.history.loading || this.history.searching || this.historyQuery) return;
    if (!this.historyRepos().some(repo => !this.history.done.has(repo.key))) return;
    if (!this.historyAtEnd()) return;
    this.loadMoreHistory(cx);
  }

  // Whether the commit list is scrolled to its end.
  historyAtEnd() {
    const scroll = this.commitScroll;
    const content = scroll?.content_size().height ?? 0;
    if (!content) return false;
    return scroll.offset().y + scroll.viewport_size().height >= content - 1;
  }

  selectCommit(commit, cx) {
    const repo = this.repoFor(commit.repoKey), cacheKey = repo ? `${repo.key}\n${commit.hash}` : "";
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
    const history = this.history, commit = history.selected;
    const repo = commit ? this.repoFor(commit.repoKey) : null;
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
    const commit = this.history.selected, repo = commit ? this.repoFor(commit.repoKey) : null;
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

  // A branch starts the history of the repository that owns it. The merged list mixes every
  // repository by date, so one repository's branch would be invisible in it: the branch shows
  // that repository alone, like picking it in the filter does.
  setBranchRef(name, cx) {
    const repoKey = this.history.selected?.repoKey;
    if (!repoKey) return;
    // What the branch pick replaces: the scope, and where every repository started.
    this.history.back.push({ filter: this.filter, refs: new Map(this.history.refs) });
    this.history.refs.set(repoKey, name);
    this.clearHistorySelection();
    this.filter = repoKey;
    this.filterOpen = false;
    this.expandedRepos.add(repoKey);
    if (this.open && this.open.key !== repoKey) this.closePreview(cx);
    if (this.mode === "history") this.loadHistory(cx, true);
    cx.notify();
  }

  // Back to the scope the last branch pick replaced.
  backBranchRef(cx) {
    const state = this.history.back.pop();
    if (!state) return;
    this.filter = state.filter;
    this.history.refs = state.refs;
    this.filterOpen = false;
    this.clearHistorySelection();
    if (this.mode === "history") this.loadHistory(cx, true);
    cx.notify();
  }

  // What the back button returns to.
  backScopeName() {
    const state = this.history.back.at(-1);
    if (!state) return null;
    if (!state.filter) return "All repositories";
    const repo = this.repoFor(state.filter);
    const branch = state.refs.get(state.filter)?.replace(/^refs\/(heads|remotes)\//, "") ?? repo?.branch ?? "HEAD";
    return `${repo?.name ?? "the repository"} · ${branch}`;
  }

  setFilter(repoKey, cx) {
    if (repoKey !== this.filter) this.clearHistorySelection();
    this.filter = repoKey;
    this.filterOpen = false;
    // A scope picked here is a new start: the back button undoes a branch pick, not this.
    this.history.back = [];
    // A branch belongs to the repository it was picked in: any other repository starts
    // from its own branch again, so the merged list never hides a branch of its own.
    const keep = repoKey ? this.history.refs.get(repoKey) : null;
    this.history.refs.clear();
    if (keep) this.history.refs.set(repoKey, keep);
    if (repoKey) {
      this.expandedRepos.add(repoKey);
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
    const rechecking = this.rechecking.has(repo.key);
    const canStage = !closed && !data?.limited && files.some(stageable);
    const branch = data?.branch ?? repo.branch;
    const showFolders = !closed && this.hoveredRepo === repo.key;
    const wrapped = this.wrappedRepos.has(repo.key);
    const submodule = repo.kind === "submodule";
    const branchLabel = () => h_flex().gap(2).items_center().line_height("18px").text_size(11).text_color(t.muted)
      .child(svg("mods/workspace-chrome/git-branch.svg").size(11).flex_none())
      .child(div().min_w(0).truncate().text_ellipsis_middle().child(branch));
    return h_flex().id(`git-repo-${repo.key}`).relative().min_h(30).flex_none().pl(6 + indent).pr(6).py(4).gap(6).items_start().rounded(6)
      .on_size_change(({ height }, cx) => {
        const twoLines = height / popupZoom() > 36;
        if (twoLines === this.wrappedRepos.has(repo.key)) return;
        if (twoLines) this.wrappedRepos.add(repo.key);
        else this.wrappedRepos.delete(repo.key);
        cx.notify();
      })
      .cursor_pointer().tooltip(`${repo.name} · ${branch}\n${repo.root}`).accessibility_label(`${closed ? "Expand" : "Collapse"} ${repo.name}`)
      .hover(style => style.bg(t.hover)).on_click((_event, cx) => {
        if (this.expandedRepos.delete(repo.key)) {
          this.rechecking.delete(repo.key);
        } else {
          const now = Date.now();
          this.expandedRepos.add(repo.key);
          this.due.delete(repo.key);
          this.rechecking.set(repo.key, "waiting");
          if (repo.kind !== "submodule") {
            for (const sub of this.repos) {
              if (sub.kind !== "submodule" || sub.parent !== repo.key || !this.expandedRepos.has(sub.key)) continue;
              if (this.pending.has(sub.key)) this.rechecking.set(sub.key, "scanning");
              else if (now >= (this.due.get(sub.key) ?? 0)) this.rechecking.set(sub.key, "waiting");
            }
          }
        }
        this.tick(cx);
        cx.notify();
      })
      .on_hover((hovered, cx) => {
        if (hovered === (this.hoveredRepo === repo.key)) return;
        this.hoveredRepo = hovered ? repo.key : null;
        cx.notify();
      })
      .child(h_flex().h(22).flex_none().gap(6).items_center()
        .child(svg(`mods/files/chevron-${closed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
        .when(submodule, el => el.child(svg("mods/workspace-chrome/layers.svg").size(13).flex_none().text_color(t.muted))))
      .child(h_flex().flex_1().min_w(0).flex_wrap().gap_x(6).items_center().pt(2).line_height("18px")
        .when(!closed && !showFolders, el => el.pr(28))
        .child(div().flex_none().max_w_full().truncate().font_medium().child(repo.name))
        .child(branchLabel().flex_none().max_w_full().when(wrapped, el => el.invisible())))
      .when(wrapped, el => el.child(branchLabel().absolute()
        .left(REPO_TEXT_LEFT + indent + (submodule ? SUBMODULE_ICON_SPACE : 0)).right(6).bottom(4)))
      .when(showFolders,
        el => el.child(action(`git-repo-folders-${repo.key}`,
          this.allFoldersOpen(repo) ? "files-explorer/collapse-all" : "files-explorer/expand-all",
          this.allFoldersOpen(repo) ? "Collapse this worktree's folders" : "Expand this worktree's folders", false, t,
          (_event, cx) => { cx.stop_propagation(); this.toggleRepoFolders(repo, cx); }, 22)))
      .when(!closed && !rechecking && Boolean(data && !data.error), el => el.child(div().flex_none().line_height("22px").text_size(11).text_color(t.dim)
        .child(String(data.total))))
      .when(canStage,
        el => el.child(action(`git-stage-all-${repo.key}`, "workspace-chrome/plus", "Stage files in this worktree", false, t,
          (_event, cx) => {
            cx.stop_propagation();
            this.mutate(repo, () => git.stageAll(repo, files.filter(stageable).map(file => file.path)), cx);
          }, 22)))
      .when(!closed && staged > 0,
        el => el.child(action(`git-unstage-all-${repo.key}`, "workspace-chrome/minus", "Unstage all changes in this worktree", false, t,
          (_event, cx) => { cx.stop_propagation(); this.mutate(repo, () => git.unstageAll(repo), cx); }, 22)));
  }

  repoBody(repo, indent, t, cx) {
    const rows = [], data = this.status.get(repo.key), files = data?.files ?? [];
    const rechecking = this.rechecking.has(repo.key);
    if (!files.length || data?.limited) {
      const label = !files.length && rechecking
        ? "Checking changes…"
        : data?.error ?? (data?.limited ? "Showing the first 1,000 changes" : data ? "No uncommitted changes" : "Checking changes…");
      rows.push(div().flex_none().px(24 + indent).py(4).tooltip(label)
        .child(readableText(`git-repo-status-${repo.key}`, label, t, 11, !rechecking && data?.error ? t.ansi1 : t.dim)));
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
          .on_mouse_down("right", (_event, cx) => {
            cx.stop_propagation();
            explorerMenu(`${repo.root}/${folder.path}`, "folder", repo.on);
          })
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
      .hover((style) => style.bg(t.hover)).on_click((_event, cx) => this.openPreview(repo, file, cx))
      .on_mouse_down("right", (_event, cx) => {
        cx.stop_propagation();
        explorerMenu(target, file.letter === "D" ? "parent" : "file", repo.on);
      })
      .child(div().w(14).flex_none().text_size(11).text_color(statusColor).child(file.letter))
      .when(file.staged, (row) => row.child(div().size(5).flex_none().rounded(3).bg(t.accent).tooltip("Staged")))
      .child(div().flex_1().min_w(0).truncate().child(name));
  }

  markdownToggle(id, t) {
    return action(id, this.markdown ? "workspace-chrome/git-compare" : "workspace-chrome/file-text",
      this.markdown ? "Show the diff" : "Markdown preview", false, t,
      (_event, cx) => this.showMarkdown(!this.markdown, cx));
  }

  svgToggle(id, t) {
    const diff = this.open.svgDiff;
    return action(id, diff ? "workspace-chrome/file-text" : "workspace-chrome/git-compare",
      diff ? "SVG preview" : "Show the diff", false, t, (_event, cx) => {
        this.open.svgDiff = !diff;
        this.imageViewport.reset();
        this.setLines([]);
        this.reloadPreview(cx);
        cx.notify();
      });
  }

  previewToolbar(t, repo, file, cx) {
    const showingMarkdown = markdownPath(file.path) && this.markdown;
    const showingImage = imagePreview(this.open);
    const findLabel = this.find.open ? "Close find (Esc)" : showingMarkdown ? "Find in preview (Ctrl+F)" : "Find in diff (Ctrl+F)";
    const label = `${repo.name} / ${file.path}`;
    return h_flex().flex_none().h(29).px(8).gap(4).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).overflow_hidden().tooltip(label)
        .child(readableText("git-changes-path", label, t, 11).truncate()))
      .when(stageable(file), (el) => el.child(action("git-stage-file", "workspace-chrome/plus", "Stage file", false, t, (_event, cx) => this.stageSelection(cx))))
      .when(file.staged && !file.conflict, (el) => el.child(action("git-unstage-file", "workspace-chrome/minus", "Unstage file", false, t, (_event, cx) => this.unstageSelection(cx))))
      .when(markdownPath(file.path), (el) => el.child(this.markdownToggle("git-toggle-preview", t)))
      .when(svgPath(file.path), (el) => el.child(this.svgToggle("git-toggle-svg", t)))
      .when(!file.dir, (el) => el.child(action("git-open-popup", "changes-readable/arrow-up-left", "Open in a popup", false, t, (_event, cx) => this.openPreview(repo, file, cx, true))))
      .when(showingImage && Boolean(this.image?.source), el => el.child(this.imageViewport.controls(t)))
      .when(!showingImage, el => el.child(action("git-find", "workspace-chrome/search", findLabel, this.find.open, t, (_event, cx) => this.find.toggle(cx))))
      .when(!showingImage && !showingMarkdown, (el) => el.child(action("git-wrap", "changes-readable/word-wrap",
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
    if (imagePreview(selection)) {
      if (this.image?.source) return this.imageViewport.render(this.image, t,
        // In the popup the image is already large; in the panel a click opens the popup on it.
        this.popupRequest ? null : () => this.openPreview(this.repoFor(selection.key), this.fileFor(selection), null, true));
      return div().p(12).child(readableText("git-image-status", this.image?.error ?? "Loading image…", t, size));
    }
    if (markdownPath(selection.path) && this.markdown) {
      if (this.preview?.text) {
        const { truncated, parts, blocks } = this.preview;
        return v_flex().size_full().min_h(0).p(12).gap(10)
          .child(markdownBody(blocks ?? parts, t, {
            id: `git-markdown-${JSON.stringify([selection.key, selection.path])}`,
            find: this.find,
            // A picture opens the same popup with the picture on top: one window, not a second one.
            onImage: (asset, title, cx) => this.showImageLayer(asset, title, cx),
            imageHeight: popupImageHeight(this.popupRequest ? this.popupMetrics()?.h : null),
            onSelection: (content, cx) => { if (content?.text) cx.write_to_clipboard(content.text); },
          }).id(this.popupRequest ? "git-popup-markdown" : "git-markdown")
            .flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.markdownScroll))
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
    const history = this.history, repos = this.historyRepos();
    if (!repos.length) return div().p(10).child(readableText("git-history-no-repo", "No Git repository", t, 13, t.dim));
    const query = this.historyQuery;
    const rows = query ? (history.results ?? []) : history.commits;
    const merged = repos.length > 1;
    const selectedVisible = Boolean(history.selected) && (!query
      || rows.some((commit) => commit.hash === history.selected.hash));
    const branches = history.branches, files = history.files, detailRows = [];
    if (selectedVisible && !history.file && history.tab === "details") {
      const selected = history.selected;
      const rest = (selected.body ?? "").split("\n").slice(1).join("\n").trim();
      detailRows.push(div().flex_none().px(12).pt(10)
        .child(readableText(`git-commit-subject-${selected.hash}`, selected.subject, t, 13, t.foreground).font_medium()));
      detailRows.push(div().flex_none().px(12).pt(4)
        .child(readableText(`git-commit-meta-${selected.hash}`,
          `${selected.author} · ${selected.authorDate}${selected.commitDate !== selected.authorDate
            ? ` · committed ${selected.commitDate}` : ""} · ${selected.short}`
          // With many repositories in one list, the branches below belong to one of them:
          // say which.
          + (merged && this.repoFor(selected.repoKey)?.name
            ? ` · ${this.repoFor(selected.repoKey).name}` : ""), t, 11)));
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
    // A virtual list: the merged history of many repositories runs to thousands of rows.
    const list = div().flex_1().min_h(0).relative()
      .child(v_virtual_list("git-commit-list", rows.length, 26,
        (index) => rows[index].hash,
        (range) => rows.slice(range.start, range.end).map((commit) => this.commitRow(commit, t, merged)))
        .size_full()
        .track_scroll(this.commitScroll)
        .on_item_click((key, cx) => {
          const commit = rows.find(entry => entry.hash === key);
          if (commit) this.selectCommit(commit, cx);
        })
        .on_scroll_wheel((_event, cx) => this.maybeLoadMore(cx)))
      .child(Scrollbar.vertical("git-commit-list").absolute().inset_0())
      .when(!rows.length, (el) => el.child(div().absolute().inset_0().p(8)
        .child(readableText("git-history-empty",
          history.error ?? (history.searching ? "Searching commits…" : history.loading ? "Loading commits…"
            : query ? "No commits match" : "No commits"), t, 13, t.dim))));
    // One repository: its name and the branch the history starts from. Many: the scope.
    const picked = !merged ? this.historyRef(repos[0]) : null;
    const branch = picked?.replace(/^refs\/(heads|remotes)\//, "") ?? repos[0].branch ?? "HEAD";
    const label = merged ? `All repositories · ${repos.length}` : `${repos[0].name} · ${branch}`;
    const state = history.loading ? " · loading…" : history.searching ? " · searching…" : "";
    const heading = v_flex().flex_none()
      .child(h_flex().flex_none().px(8).py(4).gap(2).items_center().text_size(11).text_color(t.muted)
        // w_auto: the label takes only its own width, so the arrow stays behind the branch.
        .child(readableText("git-history-repo", label, t, 11).w_auto().flex_none())
        // The arrow undoes the last branch pick, scope and all: it sits right behind the name.
        .when(this.history.back.length, (el) => el.child(
          div().id("git-history-back").flex_none().cursor_pointer().rounded(3)
            .hover((style) => style.bg(t.hover))
            .accessibility_label(`Back to ${this.backScopeName() ?? "the previous scope"}`)
            .tooltip(`Back to ${this.backScopeName() ?? "the previous scope"}`)
            .on_click((_event, cx) => this.backBranchRef(cx))
            .child(svg("mods/changes-readable/arrow-back.svg").size(12))))
        .when(state, (el) => el.child(readableText("git-history-state", state, t, 11).w_auto().flex_none())))
      .child(withInputPaste("git-commit-search-paste", this, this.historySearch,
        div().id("git-commit-search").h(28).flex_none().mx(6).mb(4).px(9).flex().items_center().rounded(7)
          .bg(t.hover).hover((style) => style.bg(t.selected)).cursor_text()
          .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
          .child(Input.new(this.historySearch).h_full().text_size(12).text_color(t.foreground)), t, "top_left"));
    // Nothing picked: the list is the whole panel, and closing a commit drops the split with it.
    if (!selectedVisible) return v_flex().flex_1().min_h(0).w_full().overflow_hidden()
      .child(heading).child(list);
    return v_resizable("git-history-split").flex_1().min_h(0).w_full()
      .child(resizable_panel().size(200).size_range(44)
        .child(v_flex().size_full().min_h(0).overflow_hidden().child(heading).child(list)))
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
                ? this.historyDiff.render(`git-commit-diff-${JSON.stringify([history.selected.repoKey, history.selected.hash, history.file.path, this.wrap])}`,
                  this.find, t, size, this.wrap)
                : div().p(12).child(readableText("git-commit-diff-loading", "Loading diff…", t, size)))))));
  }

  // One commit of the list: the row carries no handler, the list's own click picks it.
  commitRow(commit, t, merged) {
    const selected = this.history.selected?.hash === commit.hash;
    return h_flex().id(`git-commit-${commit.hash}`).h(26).flex_none().px(8).gap(8).items_center().rounded(6)
      .cursor_pointer().tooltip(`${commit.short} · ${commit.author} · ${commit.authorDate}`
        + (commit.commitDate !== commit.authorDate ? ` · committed ${commit.commitDate}` : ""))
      .when(selected, (row) => row.bg(t.selected)).hover((style) => style.bg(t.hover))
      .when(merged, (row) => row.child(div().flex_none().text_size(10).text_color(t.dim)
        .child(this.repoFor(commit.repoKey)?.name ?? "")))
      // A fixed-width hash: in a proportional font the digits and letters differ in width, so
      // every row would start its message at a different place.
      .child(div().flex_none().font_family(settings().font_family ?? "JetBrains Mono")
        .text_size(11).text_color(t.dim).child(commit.short))
      .child(div().flex_1().min_w(0).truncate().text_size(12).child(commit.subject));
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
      .on_click((_event, cx) => this.openCommitPreview(this.repoFor(this.history.selected?.repoKey), this.history.selected, file, cx))
      .on_mouse_down("right", (_event, cx) => {
        cx.stop_propagation();
        const repo = this.repoFor(this.history.selected?.repoKey);
        if (repo) explorerMenu(`${repo.root}/${file.path}`, file.letter === "D" ? "parent" : "file", repo.on);
      })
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
      .child(action("git-commit-open-popup", "changes-readable/arrow-up-left", "Open in a popup", false, t,
        (_event, cx) => this.openCommitPreview(this.repoFor(this.history.selected?.repoKey), this.history.selected, this.history.file, cx, true)))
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
    const label = current ? current.name : "All repositories";
    const chip = div().id("git-filter").h(22).min_w(0).flex().items_center().gap(4).px(6).rounded(5)
      .cursor_pointer().tooltip(label).hover((style) => style.bg(t.hover))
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
      .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(label))
      .child(svg("mods/files/chevron-down.svg").size(10).flex_none().text_color(t.dim));
    return Popup.new("git-filter-menu", chip).min_w(34).max_w(150).flex_shrink(1).anchor("top_left")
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

  // The panel's box in layout px once the overlay has been measured: its size (stored or the
  // default share) and its place, centered plus the saved offset and kept on screen.
  popupMetrics() {
    if (!this.viewport) return null;
    const w = clamp(this.popupSize?.w ?? Math.round(this.viewport.width * POPUP_WIDTH), POPUP_MIN_W, this.viewport.width);
    const h = clamp(this.popupSize?.h ?? Math.round(this.viewport.height * POPUP_HEIGHT), POPUP_MIN_H, this.viewport.height);
    return { w, h,
      left: clamp(Math.round((this.viewport.width - w) / 2 + this.popupAt.x), 0, this.viewport.width - w),
      top: clamp(Math.round((this.viewport.height - h) / 2 + this.popupAt.y), 0, this.viewport.height - h) };
  }

  // A large popup: the same diff or Markdown in a panel over a veil that covers the whole window.
  // The veil takes every press outside the panel (closing the popup), so nothing under it sees one
  // and no menu opens above it. The title bar moves the panel and the corner grip resizes it.
  renderPopup(cx) {
    const t = theme(), size = settings().font_size, request = this.popupRequest;
    const file = request.file, showingMarkdown = this.markdown && markdownPath(file.path);
    const label = displayPath(this.imageLayer?.path ?? `${request.repo.root}/${file.path}`, request.repo.on);
    const findLabel = this.find.open ? "Close find (Esc)" : showingMarkdown ? "Find in preview (Ctrl+F)" : "Find in diff (Ctrl+F)";
    const box = this.popupMetrics();
    const layer = this.imageLayer;
    const showingImage = layer || (this.mode !== "history" && imagePreview(this.open));

    // Event positions and the measured overlay are window px; element styles are layout px.
    const track = (event, cx) => {
      const drag = this.drag;
      if (!drag) return;
      // Mouse up clears the drag; a move with no left button held means it ended outside the window.
      if (event.pressed_button !== "left") {
        this.drag = null;
        this.persistDrag(drag);
        cx.notify();
        return;
      }
      const zoom = popupZoom();
      const dx = (event.position.x - drag.px) / zoom, dy = (event.position.y - drag.py) / zoom;
      if (drag.move) this.popupAt = { x: drag.ax + dx, y: drag.ay + dy };
      else this.popupSize = { w: Math.max(POPUP_MIN_W, Math.round(drag.w + dx)),
        h: Math.max(POPUP_MIN_H, Math.round(drag.h + dy)) };
      cx.notify();
    };
    const panel = box && v_flex().absolute().left(box.left).top(box.top).w(box.w).h(box.h)
      .min_h(0).overflow_hidden().rounded(10)
      .bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .shadow_lg()
      .on_mouse_down_out(({ button }, cx) => {
        if (button !== "left" && button !== "right") return;
        cx.stop_propagation();
        closeOverlay(this.overlay);
      })
      .child(h_flex().h(34).flex_none().px(12).gap(4).items_center().border_b(1).border_color(t.border)
        .cursor_default()
        .on_mouse_down("left", (event, cx) => {
          cx.stop_propagation();
          this.drag = { move: true, px: event.position.x, py: event.position.y,
            ax: this.popupAt.x, ay: this.popupAt.y };
        })
        .child(div().font_medium().flex_none().child(this.mode === "history" ? "History" : "Git"))
        // Plain text, not a selectable TextView: a selectable one shows the I-beam over the title bar.
        .when(this.mode === "history", (el) => el.child(div().flex_none().text_size(11).text_color(t.dim)
          .tooltip(request.commit.hash).child(request.commit.short)))
        .child(div().min_w(0).truncate().text_ellipsis_middle().text_size(11).text_color(t.dim).tooltip(label).child(label))
        .child(action("git-popup-copy-path", "explorer-menu/copy", "Copy Full Path", false, t,
          (_event, cx) => cx.write_to_clipboard(label)))
        .child(div().flex_1())
        // A Markdown picture raises an image layer over the file in both Changes and History popups.
        .when(Boolean(layer), (el) => el.child(action("git-popup-back", "workspace-chrome/chevron-left",
          "Back to the file", false, t, (_event, cx) => { this.imageLayer = null; this.imageViewport.reset(); cx.notify(); })))
        // The picture layer has no text: diff/preview, find and wrap mean nothing over it.
        .when(Boolean(layer || this.image?.source), el => el.child(this.imageViewport.controls(t)))
        .when(!showingImage, (el) => el.child(action("git-popup-find", "workspace-chrome/search", findLabel, this.find.open, t, (_event, cx) => this.find.toggle(cx))))
        .when(!showingImage && !showingMarkdown, (el) => el.child(action("git-popup-wrap", "changes-readable/word-wrap",
          this.wrap ? "Turn off word wrap" : "Turn on word wrap", this.wrap, t, (_event, cx) => {
            this.wrap = !this.wrap;
            (this.mode === "history" ? this.historyDiff : this.diff).selectedRows.clear();
            localStorage.setItem("diff.wrap", String(this.wrap));
            cx.notify();
          })))
        .when(!layer && markdownPath(file.path), (el) => el.child(this.markdownToggle("git-popup-toggle-preview", t)))
        .when(!layer && this.mode !== "history" && svgPath(file.path), (el) => el.child(this.svgToggle("git-popup-toggle-svg", t)))
        .child(action("git-popup-panel", "changes-readable/arrow-down-right", "Show in the side panel", false, t, () => this.openInPanel()))
        .child(action("git-popup-close", "workspace-chrome/x", "Close (Esc)", false, t, () => closeOverlay(this.overlay))))
      .when(this.find.open, (el) => el.child(this.find.render("git-popup-find-bar", t)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())))
      // A real flex column: a plain div has no layout, and the image viewport inside it (a percent-
      // sized picture) would collapse to nothing. The panel's own body is a v_flex already.
      .child(v_flex().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(this.mode === "history" && !showingMarkdown
          ? (this.historyDiff.rows.length ? this.historyDiff.render(`git-popup-diff-${JSON.stringify([file.path, this.wrap])}`, this.find, t, size, this.wrap)
            : div().p(12).child(readableText("git-popup-loading", "Loading diff…", t, size)))
          : this.previewBody(t, size))
        // Inside the body, so the title bar's back button stays clickable above it.
        .when(Boolean(layer), (el) => el.child(div().absolute().inset_0().bg(t.background)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(this.imageViewport.render(layer, t)))))
      .when(Boolean(this.note), (el) => el.child(div().flex_none().px(12).pb(8)
        .child(readableText("git-popup-note", this.note, t, 11, t.ansi1))))
      .when(Boolean(box), (el) => el.child(this.resizeGrip(t)));
    const root = div().id("git-popup").size_full().relative()
      .track_focus(this.handle)
      .on_size_change(({ width, height }, cx) => {
        const zoom = popupZoom(), viewport = { width: width / zoom, height: height / zoom };
        if (this.viewport && Math.abs(viewport.width - this.viewport.width) < 2
          && Math.abs(viewport.height - this.viewport.height) < 2) return;
        this.viewport = viewport;
        cx.notify();
      })
      .on_action("overlay.close", (_event, cx) => {
        cx.stop_propagation();
        // The picture layer is the innermost thing Esc closes.
        if (this.imageLayer) {
          this.imageLayer = null;
          this.imageViewport.reset();
          cx.notify();
          return;
        }
        if (this.find.open) this.find.close(cx);
        else closeOverlay(this.overlay);
      })
      .on_window_mouse_move(track)
      .on_window_mouse_up("left", (event, cx) => {
        const drag = this.drag;
        if (!drag) return;
        this.drag = null;
        this.persistDrag(drag);
        cx.notify();
      })
      .when(Boolean(panel), (el) => el.child(panel));
    return this.find.bind(root, cx => { if (!showingImage) this.find.show(cx); });
  }

  // Where a finished drag leaves the panel: remembered across popups.
  persistDrag(drag) {
    if (drag.move) setShared(POPUP_AT_KEY, this.popupAt);
    else setShared(POPUP_SIZE_KEY, this.popupSize);
  }

  render(cx) {
    if (this.popupRequest) return this.renderPopup(cx);
    this.acceptPreview(cx);
    this.tick(cx);
    const t = theme(), bare = props()?.bare === true;
    const headerAction = (id, icon, label, onClick, spin = false) => action(id, icon, label, false, t, onClick, 24, false, spin, 14);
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
        .when(!bare, (el) => el.border_b(1).border_color(t.border)
          .child(div().font_semibold().flex_none().child("Git")))
        .child(this.modeButton("git-mode-changes", "Changes", "changes", t, cx))
        .child(this.modeButton("git-mode-history", "History", "history", t, cx))
        .child(div().flex_1())
        .child(this.filterChip(t, cx))
        .child(h_flex().flex_none().gap(2)
          .child(headerAction("git-refresh", "agent-session-history/refresh",
            this.manualRefresh ? "Refreshing…" : "Refresh repositories", (_event, cx) => {
              this.refresh(cx, true);
              cx.notify();
            }, this.manualRefresh))
          .when(this.mode === "changes", (el) => el
            .child(headerAction("git-expand-all", "files-explorer/expand-all", "Expand one level", (_event, cx) => this.setGroupsExpanded(true, cx)))
            .child(headerAction("git-collapse-all", "files-explorer/collapse-all", "Collapse all groups", (_event, cx) => this.setGroupsExpanded(false, cx))))))
      .child(this.mode === "changes" ? this.changesBody(t, cx) : this.historyBody(t, cx))
      .when(Boolean(this.note), (el) => el.child(div().flex_none().px(10).pb(8)
        .child(readableText("git-action-note", this.note, t, 11, t.ansi1))))
      .when(this.mode === "changes", (el) => el.child(this.footer(t, cx)));
    return this.find.bind(panel, cx => this.find.show(cx));
  }
}
