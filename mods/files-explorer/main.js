// A lazy file browser for the active Space's starting folder, with bounded read-only previews.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Input, InputState } from "gpui-base";
import { spaces, exec, readTextFile, watchFolder, theme, settings, window, props, layoutOptions, openOverlay, closeOverlay, run, shared, setShared } from "herdr";
import { ContentFind } from "./content-find.js";
import { canOpenExplorer, explorerMenu } from "./explorer-row.js";
import { imageCache, imagePath, ImageViewport, loadImage } from "./image-preview.js";
import { loadImages, markdownBody } from "./markdown-body.js";
import { dirname, segments } from "./markdown-images.js";
import { MAX_DEPTH, RESULT_ROWS, pathHit, pathTree, searchPaths } from "./path-search.js";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active);
  return { cwd: space?.folder, on: space?.machine ?? null, space: space?.id };
}
const key = () => JSON.stringify(location());
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const markdownPath = path => /\.(?:md|markdown|mdown|mkd)$/i.test(path);
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000, DIRECTORY_BATCH = 6, POLL_FOLDERS = 24, MAX_TEXT = 400000;
const searchContext = "ReadablePathSearch", searchAction = "herdr_readable_path_search", closeSearch = "herdr_readable_path_search_close";
// Files open in a popup centered on the Herdr window unless the layout option is off.
// A click reads layoutOptions() itself, so it uses the current value whatever the panel last rendered with.
// A popup reads the same space the panel does; shared "herdr-readable.files-preview" says which file to show.
const previewShared = "herdr-readable.files-preview";

// The large preview: one full-window overlay of kind "window" that draws its own veil and a
// panel inside it. The veil swallows presses outside the panel (closing it), so nothing under it
// sees them and no menu can open above it; a press on the title bar moves the panel and the
// bottom-right grip resizes it, both as plain view state, so the box follows the pointer.
const POPUP_WINDOW = "herdr-readable.files-preview-panel";
const POPUP_SIZE_KEY = "files.popup-size";
// The panel's offset from centered, in layout px (0, 0 is the middle).
const POPUP_AT_KEY = "files.popup-at";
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

function headerAction(id, icon, label, t, onClick, active = false, spin = false) {
  return div().id(id).size(24).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
    .accessibility_label(label).tooltip(label)
    .text_color(active ? t.foreground : t.muted).when(active, el => el.bg(t.selected))
    .hover(style => style.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(onClick)
    .child(svg(`mods/${icon}.svg`).size(15).when(spin, el => el.spin(900)));
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; link=[bool]$_.LinkType; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then if [ -L "$p" ]; then kind=l; else kind=d; fi; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" || fields[i] === "l", link: fields[i] === "l" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.overlay = props()?.overlay ?? null;
    this.popup = props()?.popup ?? null;
    this.imageViewport = new ImageViewport();
    this.markdownImages = new Map();
    this.handle = cx.focus_handle();
    this.find = new ContentFind(this.handle, cx);
    this.wrap = localStorage.getItem("files.wrap") === "true";
    this.code = this.markdown = this.image = null;
    this.preview = false;
    if (this.popup) {
      this.root = this.popup.root;
      this.on = this.popup.on ?? null;
      this.file = this.popup.path;
      this.selected = this.file;
      // The panel's size and offset (layout px) and the overlay's measured box (layout px).
      this.popupSize = storedPopupSize();
      this.popupAt = storedPopupAt() ?? { x: 0, y: 0 };
      this.viewport = null;
      this.drag = null;
      this.context = { key: "popup", cwd: this.root, on: this.on };
      // The pictures the opener already had decoded, and one asked to open on top of the file.
      this.imageLayer = this.popup.image ?? null;
      this.show(this.file, cx, this.popup.images);
      this.handle.focus();
      return;
    }
    this.saved = new Map();
    this.previewRequest = shared(previewShared)?.id ?? null;
    this.pathInput = InputState.new({ placeholder: "Search files and folders" });
    this.pathInput.on("change", (_event, cx) => this.queuePathSearch(cx));
    this.pathInput.on("submit", (_event, cx) => {
      const first = this.pathMatches().find(([, dir]) => !dir);
      if (first) this.openPath(first[0], cx);
    });
    const bindings = Symbol.for(searchAction);
    if (!globalThis[bindings]) {
      cx.bind_keys([searchContext, `${searchContext} > Input`].flatMap(context => [
        { keystroke: "ctrl-f", action: searchAction, context },
        { keystroke: "cmd-f", action: searchAction, context },
        { keystroke: "escape", action: closeSearch, context },
      ]));
      globalThis[bindings] = true;
    }
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.truncated = new Set(); this.marks = {};
    this.selected = null;
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  // A click on a file opens the large popup centered on the Herdr window, unless the layout turns it off.
  openPreview(path, cx, asPopup = layoutOptions().popup_views !== false) {
    this.selected = path;
    if (!asPopup) {
      this.show(path, cx);
      return;
    }
    openOverlay({ mod: "files-explorer", kind: "window", frame: "none", key: POPUP_WINDOW,
      width: 1, height: 1, props: { popup: { path, root: this.root, on: this.on, images: imageCache(this.markdownImages) } } });
  }

  // A markdown image: the same popup, the picture over the file it came from. From the side panel
  // the popup is opened with the image on top; inside the popup the layer is just raised.
  showImageLayer(source, title, cx) {
    if (this.popup) {
      this.imageLayer = { source, title };
      this.imageViewport.reset();
      cx?.notify();
      return;
    }
    openOverlay({ mod: "files-explorer", kind: "window", frame: "none", key: POPUP_WINDOW, width: 1, height: 1,
      props: { popup: { path: this.file, root: this.root, on: this.on,
        images: imageCache(this.markdownImages), image: { source, title } } } });
  }

  // The bottom-right grip: a press starts a resize; the overlay's mouse move and release finish it.
  resizeGrip(t) {
    return div().id("files-popup-resize").absolute().bottom_0().right_0().size(16).cursor_nwse_resize()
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

  // The popup's ↗: the same file, shown inline in the side panel.
  // The popup's ↘: the same file, shown inline in the side panel. The panel's copy does not render
  // while the panel is hidden, so it could not see the request; show the panel from here.
  openInPanel() {
    setShared(previewShared, { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      path: this.file, root: this.root, on: this.on, images: imageCache(this.markdownImages) });
    run("layout.select", { stack: "panel-body", child: "files" });
    run("layout.show", { id: "panel" });
    closeOverlay(this.overlay);
  }

  // A popup asked to move a file back into the panel. render() may not focus or blur inputs,
  // so the hand-off runs as a task; until one can serve it, the request is left unconsumed.
  acceptPreview(cx) {
    const request = shared(previewShared);
    if (!request || request.id === this.previewRequest) return;
    if (request.root !== this.root || (request.on ?? null) !== (this.on ?? null)) return;
    this.previewRequest = request.id;
    cx.timer.after(0, cx => {
      // The panel may have switched spaces between the click and this task.
      if (request.root !== this.root || (request.on ?? null) !== (this.on ?? null)) return;
      run("layout.select", { stack: "panel-body", child: "files" });
      run("layout.show", { id: "panel" });
      this.show(request.path, cx, request.images);
      this.handle.focus();
    });
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading || this.expansion) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && (this.popup ? true : key() === context.key);
  }

  async loadFolder(path, context, expansion) {
    if (!this.current(context) || (path && !this.folders.has(path)) || (expansion && this.expansion !== expansion)) return;
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path)) || (expansion && this.expansion !== expansion)) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.truncated.add(path);
    else this.truncated.delete(path);
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      if (this.pathSearch) this.pathInput.blur();
      this.pathSearch = null;
      this.selected = null;
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.truncated.clear(); this.marks = {}; this.show(null); this.error = null; this.expansion = null;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        const folders = [...this.folders];
        const offset = folders.length ? (context.listOffset ?? 0) % folders.length : 0;
        const paths = ["", ...folders.slice(offset, offset + POLL_FOLDERS)];
        context.listOffset = offset + POLL_FOLDERS < folders.length ? offset + POLL_FOLDERS : 0;
        for (let index = 0; index < paths.length; index += DIRECTORY_BATCH) {
          if (!this.current(context)) return;
          await Promise.all(paths.slice(index, index + DIRECTORY_BATCH).map(path => this.loadFolder(path, context)));
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
        this.truncated.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  expandAll(cx) {
    if (this.expansion || !this.root) return;
    const expansion = {}, context = this.context;
    this.expansion = expansion;
    this.error = null;
    cx.spawn(async cx => {
      try {
        const queue = [{ path: "", depth: 0 }];
        for (let index = 0; index < queue.length && this.expansion === expansion && this.current(context);) {
          const batch = queue.slice(index, index + DIRECTORY_BATCH);
          index += batch.length;
          const results = await Promise.allSettled(batch.map(({ path }) => (
            path && !this.entries.has(path) ? this.loadFolder(path, context, expansion) : null
          )));
          if (this.expansion !== expansion || !this.current(context)) return;
          for (const [offset, { path, depth }] of batch.entries()) {
            if (results[offset].status === "rejected") {
              this.folders.delete(path);
              this.error = "Some folders could not be expanded";
              continue;
            }
            if ((path && !this.folders.has(path)) || depth >= MAX_DEPTH) continue;
            for (const entry of this.entries.get(path) ?? []) {
              if (!entry.dir || entry.link) continue;
              const child = path ? `${path}/${entry.name}` : entry.name;
              this.folders.add(child);
              queue.push({ path: child, depth: depth + 1 });
            }
          }
          if ([...this.entries.values()].reduce((total, entries) => total + entries.length, 0) >= TOTAL) {
            for (const { path } of queue.slice(index)) {
              if (this.entries.has(path)) continue;
              this.folders.delete(path);
            }
            if (index < queue.length) this.truncated.add(batch[0].path);
            return;
          }
          cx.notify();
        }
      } finally {
        if (this.expansion === expansion) this.expansion = null;
        cx.notify();
      }
    });
    cx.notify();
  }

  collapseAll(cx) {
    this.expansion = null;
    this.selected = null;
    this.folders.clear();
    for (const path of this.entries.keys()) if (path) this.entries.delete(path);
    for (const path of this.truncated) if (path) this.truncated.delete(path);
    this.error = null;
    cx.notify();
  }

  showPathSearch(cx) {
    if (!this.root) return;
    if (!this.pathSearch) {
      this.pathInput.set_value("");
      this.pathSearch = { query: "", toggled: new Set(), folders: new Map() };
    }
    this.pathInput.set_selected_range({ start: 0, end: this.pathInput.value().length });
    this.pathInput.focus();
    cx.notify();
  }

  closePathSearch(cx) {
    this.pathSearch = null;
    this.pathInput.blur();
    this.handle.focus();
    cx.notify();
  }

  queuePathSearch(cx) {
    const search = this.pathSearch, context = this.context;
    if (!search) return;
    const query = this.pathInput.value().trim().toLowerCase().replaceAll("\\", "/");
    if (search.query === query) return;
    search.query = query;
    search.toggled.clear();
    search.failed = false;
    cx.notify();
    if (search.running || !search.query) return;
    search.running = true;
    cx.spawn(async cx => {
      try {
        while (this.pathSearch === search && this.current(context) && search.query) {
          const query = search.query, previous = search.result;
          if (previous && (previous.query === query || (!previous.more && !previous.partial
            && query.includes(previous.query) && !previous.entries.some(([, dir]) => dir)))) break;
          await cx.sleep(160);
          if (this.pathSearch !== search || !this.current(context)) return;
          if (query !== search.query) continue;
          try { search.result = { query, ...await searchPaths(context.cwd, context.on, query) }; }
          catch { if (query === search.query) search.failed = true; }
          if (query === search.query) break;
        }
      } finally {
        search.running = false;
        if (this.pathSearch === search && this.current(context)) cx.notify();
      }
    });
  }

  pathMatches() {
    const { query, result } = this.pathSearch ?? {};
    if (!query) return [];
    const matches = path => path.toLowerCase().includes(query);
    if (result && query.includes(result.query)) {
      const hits = result.entries.filter(([path]) => matches(path));
      if (hits.length) return hits;
    }
    const loaded = new Map();
    for (const [prefix, entries] of this.entries) {
      for (const entry of entries) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        const hit = pathHit(path, entry.dir, query);
        if (hit) loaded.set(...hit);
      }
    }
    return [...loaded];
  }

  // Keep the search: going back from this preview returns to the results, not the tree.
  // A path result opens the same popup a tree row does, so both sides of the panel agree.
  openPath(path, cx) {
    if (!this.pathSearch || !this.current(this.context)) return;
    this.pathInput.blur();
    this.selected = path;
    this.openPreview(path, cx);
    this.handle.focus();
  }

  pathSearchBar(t) {
    return h_flex().id("files-path-search-bar").flex_none().h(34).px(8).gap(4).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).h(25).px(6).rounded(5).border_1().border_color(t.input)
        .child(Input.new(this.pathInput).size_full().text_size(12).text_color(t.foreground)))
      .child(headerAction("files-close-path-search", "workspace-chrome/x", "Close search (Esc)", t, (_e, cx) => this.closePathSearch(cx)));
  }

  toggleSearchFolder(node, open, cx) {
    const search = this.pathSearch;
    if (!search.toggled.delete(node.path)) search.toggled.add(node.path);
    if (!open && !node.children?.size && !search.folders.has(node.path)) {
      const context = this.context, folder = {};
      search.folders.set(node.path, folder);
      cx.spawn(async cx => {
        try {
          const entries = await directory(under(context.cwd, node.path), context.on);
          folder.limited = entries.length > PER_FOLDER;
          folder.entries = entries.slice(0, PER_FOLDER).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
        } catch {
          folder.error = true;
        }
        if (this.pathSearch === search && this.current(context)) cx.notify();
      });
    }
    cx.notify();
  }

  searchRows(nodes, t, depth = 0, rows = []) {
    const search = this.pathSearch;
    for (const node of nodes) {
      if (rows.length >= TOTAL) break;
      const open = node.dir && (Boolean(node.children?.size) !== search.toggled.has(node.path));
      const arrow = node.dir ? div().id(`path-toggle-${node.path}`).size(18).flex_none().flex().items_center().justify_center()
        .rounded(4).cursor_pointer().hover(s => s.bg(t.selected))
        .accessibility_label(`${open ? "Collapse" : "Expand"} ${node.path}`)
        .on_click((_event, cx) => this.toggleSearchFolder(node, open, cx))
        .child(svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(12).text_color(t.dim))
        : div().w(18).flex_none();
      rows.push(this.fileRow(node.path, node, depth, t,
        (_event, cx) => node.dir ? this.toggleSearchFolder(node, open, cx) : this.openPath(node.path, cx), arrow));
      if (!open) continue;
      if (node.children?.size) {
        this.searchRows(node.children.values(), t, depth + 1, rows);
        continue;
      }
      const folder = search.folders.get(node.path);
      if (folder?.entries?.length && depth < MAX_DEPTH) this.searchRows(folder.entries.map(entry => ({
        ...entry, path: `${node.path}/${entry.name}`,
      })), t, depth + 1, rows);
      const label = folder?.error ? "Cannot list this folder" : !folder?.entries ? "Loading…"
        : folder.limited ? `Showing first ${PER_FOLDER} entries` : !folder.entries.length ? "Empty folder" : "";
      if (label) rows.push(div().pl(38 + Math.min(depth, 8) * 18).py(4).text_size(11).text_color(t.dim).child(label));
    }
    return rows;
  }

  pathResults(t) {
    const { result, query, running, failed } = this.pathSearch;
    const matches = this.pathMatches();
    const message = failed ? "Search unavailable · showing loaded paths"
      : running ? "Searching…"
      : result?.more && result.query === query || matches.length > RESULT_ROWS ? `Showing first ${RESULT_ROWS} matches · refine your search`
      : result?.partial ? "Some paths could not be searched" : "";
    return v_flex().id("files-path-results").flex_1().min_h(0).overflow_y_scrollbar().p(6)
      .children(this.searchRows(pathTree(matches.slice(0, RESULT_ROWS)).values(), t))
      .when(!matches.length && !message, el => el.child(div().p(8).text_size(12).text_color(t.dim).child("No matching paths")))
      .when(Boolean(message), el => el.child(div().p(8).text_size(11).text_color(t.dim).child(message)));
  }

  // `images` carries pictures another copy already decoded (popup → panel), so they are not read again.
  show(path, cx, images = null) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null; this.image = null;
    if (!path || imagePath(path)) this.find.hide();
    this.find.setTarget(undefined);
    this.markdown = null;
    this.preview = false;
    this.imageViewport.reset();
    this.markdownImages = new Map(Object.entries(images ?? {}).map(([at, source]) => [at, { source }]));
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    const request = this.fileRequest = {};
    const current = () => this.file === path && this.fileRequest === request && this.current(context);
    cx.spawn(async cx => {
      try {
        if (imagePath(path)) {
          const image = await loadImage(under(root, path), on);
          if (current()) this.image = image;
          return;
        }
        const text = await readTextFile(under(root, path), { on });
        if (!current()) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        const markdown = markdownPath(path), truncated = text.length > MAX_TEXT;
        const content = (truncated ? text.slice(0, MAX_TEXT) : text).replace(/\r\n/g, "\n");
        this.code = EditorState.new({ language: markdown ? "markdown" : (LANG[ext] ?? ext), readonly: true, soft_wrap: this.wrap,
          value: truncated ? content + "\n… (file truncated)" : content,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
        this.source = content;
        if (markdown) {
          const parts = segments(content, dirname(under(root, path)));
          this.markdown = { text: content, truncated, parts };
          loadImages(parts, this.markdownImages, on, cx);
        }
        this.updateFindTarget();
      } catch (error) {
        if (current()) {
          this.fileError = imagePath(path) ? String(error.message ?? error) : "Cannot preview this file (binary, too large, or unreadable)";
        }
      }
      finally { cx.notify(); }
    });
  }

  toggleWrap(cx) {
    this.wrap = !this.wrap;
    this.code.set_soft_wrap(this.wrap);
    localStorage.setItem("files.wrap", String(this.wrap));
    cx.notify();
  }

  updateFindTarget() {
    if (this.preview) this.find.setTarget(this.markdown?.text);
    else this.find.setEditor(this.code, this.source);
  }

  fileBody(t) {
    const prefix = this.popup ? "files-popup-markdown" : "files-markdown";
    if (this.preview && this.markdown) {
      const { text, truncated, parts } = this.markdown;
      if (!text) return div().p(12).text_color(t.dim).child("Empty Markdown file");
      return v_flex().flex_1().min_h(0).w_full().p(12)
        .child(div().flex_1().min_h(0).w_full().overflow_y_scrollbar()
          .child(markdownBody(parts, t, {
            id: `${prefix}-${JSON.stringify([this.on, this.root, this.file])}`,
            find: this.find,
            // A picture opens the same popup with the picture on top: one window, not a second one.
            onImage: (source, title, cx) => this.showImageLayer(source, title, cx),
            imageHeight: popupImageHeight(this.popupMetrics()?.h),
          })))
        .when(truncated, el => el.child(div().flex_none().text_size(11).text_color(t.dim).child("Markdown preview truncated")));
    }
    if (this.code) {
      const font = settings();
      return Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0);
    }
    if (this.image?.source) return div().flex_1().min_h(0)
      // In the popup the image is already large; in the panel a click opens the popup on it.
      .child(this.imageViewport.render(this.image.source, t,
        this.popup ? null : () => this.openPreview(this.file, null, true)));
    return div().p(12).text_color(t.dim).child(this.fileError || "Loading file…");
  }

  fileRow(path, entry, depth, t, click, arrow = null) {
    const target = under(this.root, path), mark = this.marks[target], open = this.folders.has(path);
    const result = Boolean(arrow);
    const label = h_flex().flex_1().min_w(0).h_full().gap(7).items_center()
      .when(result, el => el.id(`path-open-${path}`).on_click(click))
      .child(svg(`mods/files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().child(entry.name))
      .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)));
    return h_flex().id(`${result ? "path" : "file"}-${path}`).h(28).flex_none().pl(8 + (result ? Math.min(depth, 8) : depth) * 18).pr(8).gap(7)
      .items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
      .when(!result, row => row.on_click(click))
      .when(!result && path === this.selected, row => row.bg(t.selected))
      .when(result, row => row.tooltip(path))
      .when(canOpenExplorer(target, this.on), row => row.on_mouse_down("right", (_event, cx) => {
        cx.stop_propagation();
        explorerMenu(target, entry.dir ? "folder" : "file");
      }))
      .child(arrow ?? (entry.dir ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none()))
      .child(label);
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > MAX_DEPTH) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      out.push(this.fileRow(path, entry, depth, t, (_e, cx) => {
        this.selected = path;
        if (entry.dir) this.toggle(path, cx);
        else this.openPreview(path, cx);
        this.handle.focus();
      }));
      if (entry.dir && this.folders.has(path)) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  // `prefix` keeps a popup's controls apart from the panel's: both copies can be on screen at once
  // and element state is keyed by id within the window.
  headerActions(t, cx, prefix = "files") {
    const findLabel = this.find.open ? "Close find (Esc)" : this.preview ? "Find in preview (Ctrl+F)" : "Find in file (Ctrl+F)";
    return [
      div().when(Boolean(this.code), el => el.child(headerAction(`${prefix}-find`, "workspace-chrome/search",
        findLabel, t, (_e, cx) => this.find.toggle(cx), this.find.open))),
      div().when(Boolean(this.code) && !this.preview, el => el.child(headerAction(`${prefix}-toggle-wrap`, "changes-readable/word-wrap",
        this.wrap ? "Turn off word wrap" : "Turn on word wrap", t, (_e, cx) => this.toggleWrap(cx), this.wrap))),
      div().when(Boolean(this.markdown), el => el.child(headerAction(`${prefix}-toggle-preview`,
        this.preview ? "files/file" : "workspace-chrome/file-text", this.preview ? "Show source" : "Markdown preview", t,
        (_e, cx) => {
          this.preview = !this.preview;
          this.updateFindTarget();
          if (!this.find.open) this.handle.focus();
          cx.notify();
        }))),
    ];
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

  // A large popup: the same preview in a panel over a veil that covers the whole window. The veil
  // takes every press outside the panel (closing the popup), so the files under it never see one
  // and no menu opens above it. The title bar moves the panel and the corner grip resizes it.
  renderPopup(cx) {
    const t = theme();
    const label = this.file ? `${this.popup.root} / ${this.file}` : "";
    const box = this.popupMetrics();
    // The picture over the file it came from: the file stays mounted under it, so coming back keeps
    // the spot and the find highlights.
    const layer = this.imageLayer;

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
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
      .child(h_flex().h(34).flex_none().px(12).gap(4).items_center().border_b(1).border_color(t.border)
        .cursor_default()
        .on_mouse_down("left", (event, cx) => {
          cx.stop_propagation();
          this.drag = { move: true, px: event.position.x, py: event.position.y,
            ax: this.popupAt.x, ay: this.popupAt.y };
        })
        .child(div().font_medium().flex_none().child("Files"))
        .child(div().flex_1().min_w(0).overflow_hidden().tooltip(layer?.title || label)
          .child(div().truncate().text_size(12).text_color(t.dim).child(layer?.title || label)))
        .when(Boolean(layer), el => el.child(headerAction("files-popup-back", "workspace-chrome/chevron-left",
          "Back to the file", t, (_e, cx) => { this.imageLayer = null; this.imageViewport.reset(); cx.notify(); })))
        // The picture layer has no text: find, wrap and source/preview mean nothing over it.
        .when(!layer, el => el.children(this.headerActions(t, cx, "files-popup")))
        .child(headerAction("files-popup-panel", "files-explorer/arrow-down-right", "Show in the side panel", t, () => this.openInPanel()))
        .child(headerAction("files-popup-close", "workspace-chrome/x", "Close (Esc)", t, () => closeOverlay(this.overlay))))
      .when(this.find.open, el => el.child(this.find.render("files-popup-find-bar", t)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())))
      // A real flex column: a plain div has no layout, and the image viewport inside it (a percent-
      // sized picture) would collapse to nothing. The panel's own body is a v_flex already.
      .child(v_flex().flex_1().min_h(0).relative()
        .child(this.fileBody(t))
        .when(Boolean(layer), el => el.child(div().absolute().inset_0().bg(t.background)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(this.imageViewport.render(layer.source, t))))
        .child(this.resizeGrip(t)));
    const root = div().id("files-popup").size_full().relative()
      // The native dialog's veil: dark, and every press outside the panel closes the popup.
      .bg("#00000059").track_focus(this.handle)
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); closeOverlay(this.overlay); })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); closeOverlay(this.overlay); })
      .on_size_change(({ width, height }, cx) => {
        const zoom = popupZoom(), viewport = { width: width / zoom, height: height / zoom };
        if (this.viewport && Math.abs(viewport.width - this.viewport.width) < 2
          && Math.abs(viewport.height - this.viewport.height) < 2) return;
        this.viewport = viewport;
        cx.notify();
      })
      .on_key_down((event, cx) => {
        if (event.key !== "escape") return;
        // The picture layer is the innermost thing Esc closes.
        if (this.imageLayer) {
          this.imageLayer = null;
          this.imageViewport.reset();
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (this.find.open) return;
        closeOverlay(this.overlay);
        cx.stop_propagation();
      })
      .on_window_mouse_move(track)
      .on_window_mouse_up("left", (event, cx) => {
        const drag = this.drag;
        if (!drag) return;
        this.drag = null;
        this.persistDrag(drag);
        cx.notify();
      })
      .when(Boolean(panel), el => el.child(panel));
    return this.find.bind(root, cx => this.find.show(cx));
  }

  // Where a finished drag leaves the panel: remembered across popups.
  persistDrag(drag) {
    if (drag.move) setShared(POPUP_AT_KEY, this.popupAt);
    else setShared(POPUP_SIZE_KEY, this.popupSize);
  }

  render(cx) {
    if (this.popup) return this.renderPopup(cx);
    this.acceptPreview(cx);
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const bare = props()?.bare === true;
    const searching = Boolean(this.pathSearch), hasQuery = searching && Boolean(this.pathInput.value().trim());
    const panel = v_flex().id("files").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .when(!this.file && Boolean(this.root), el => el.key_context(searchContext)
        .on_action(searchAction, (_e, cx) => this.showPathSearch(cx))
        .on_action(closeSearch, (_e, cx) => {
          if (this.pathSearch) this.closePathSearch(cx);
          else cx.propagate();
        }))
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(!this.file, el => el.on_mouse_down("left", () => this.handle.focus()))
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(!this.file && Boolean(this.root), el => el.child(headerAction("files-search-paths", "workspace-chrome/search",
          searching ? "Close search (Esc)" : "Search files and folders (Ctrl+F)", t,
          (_e, cx) => searching ? this.closePathSearch(cx) : this.showPathSearch(cx), searching)))
        .when(Boolean(this.file), el => el.child(headerAction("files-open-popup", "files-explorer/arrow-up-left",
          "Open in a popup", t, (_e, cx) => this.openPreview(this.file, cx, true))))
        .when(Boolean(this.file), el => el.child(h_flex().flex_none().items_center().children(this.headerActions(t, cx))))
        .when(!this.file && !searching && Boolean(this.entries.get("")?.some(entry => entry.dir)), el => el.child(h_flex().flex_none().items_center()
          .child(headerAction("files-expand-all", this.expansion ? "workspace-chrome/spinner" : "files-explorer/expand-all",
            this.expansion ? "Expanding folders…" : "Expand all folders", t, (_e, cx) => this.expandAll(cx), false, Boolean(this.expansion)))
          .child(headerAction("files-collapse-all", "files-explorer/collapse-all", "Collapse all folders", t, (_e, cx) => this.collapseAll(cx))))))
      .when(!this.file && searching, el => el.child(this.pathSearchBar(t)))
      .when(!this.file && hasQuery, el => el.child(this.pathResults(t)))
      .when(!this.file && !hasQuery, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar()
        .p(6).on_mouse_down("left", () => this.handle.focus()).children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.truncated.size > 0, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(this.find.open, el => el.child(this.find.render("files-find-bar", t)))
      .when(Boolean(this.file), el => el.child(this.fileBody(t)));
    return this.find.bind(panel, cx => this.find.show(cx));
  }
}
