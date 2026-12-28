// A lazy file browser for the active Space's starting folder, with bounded read-only previews.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Input, InputState } from "gpui-base";
import { spaces, exec, readTextFile, watchFolder, theme, settings, window, props } from "herdr";
import { ContentFind } from "./content-find.js";
import { canOpenExplorer, explorerMenu } from "./explorer-row.js";
import { imagePath, ImageViewport, loadImage } from "./image-preview.js";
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

function headerAction(id, icon, label, t, onClick, active = false, spin = false) {
  return div().id(id).size(24).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
    .accessibility_label(label).tooltip(label)
    .text_color(active ? t.foreground : t.muted).when(active, el => el.bg(t.selected))
    .hover(style => style.bg(t.hover)).on_click(onClick)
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
    this.saved = new Map();
    this.imageViewport = new ImageViewport();
    this.markdownImages = new Map();
    this.handle = cx.focus_handle();
    this.find = new ContentFind(this.handle, cx);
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
    this.wrap = localStorage.getItem("files.wrap") === "true";
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.truncated = new Set(); this.marks = {};
    this.selected = null;
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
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
    return this.context === context && key() === context.key;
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
  openPath(path, cx) {
    if (!this.pathSearch || !this.current(this.context)) return;
    this.pathInput.blur();
    this.selected = path;
    this.show(path, cx);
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

  show(path, cx) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null; this.image = null;
    if (!path || imagePath(path)) this.find.hide();
    this.find.setTarget(undefined);
    this.markdown = null;
    this.preview = false;
    this.imageViewport.reset();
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
    if (this.preview && this.markdown) {
      const { text, truncated, parts } = this.markdown;
      if (!text) return div().p(12).text_color(t.dim).child("Empty Markdown file");
      return v_flex().flex_1().min_h(0).w_full().p(12)
        .child(div().flex_1().min_h(0).w_full().overflow_y_scrollbar()
          .child(markdownBody(parts, t, {
            id: `files-markdown-${JSON.stringify([this.on, this.root, this.file])}`,
            find: this.find,
          })))
        .when(truncated, el => el.child(div().flex_none().text_size(11).text_color(t.dim).child("Markdown preview truncated")));
    }
    if (this.code) {
      const font = settings();
      return Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0);
    }
    if (this.image) return div().flex_1().min_h(0).child(this.imageViewport.render(this.image.source, t));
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
        else this.show(path, cx);
        this.handle.focus();
      }));
      if (entry.dir && this.folders.has(path)) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const bare = props()?.bare === true;
    const findLabel = this.find.open ? "Close find (Esc)" : this.preview ? "Find in preview (Ctrl+F)" : "Find in file (Ctrl+F)";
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
        .when(Boolean(this.code), el => el.child(headerAction("files-find", "workspace-chrome/search",
          findLabel, t, (_e, cx) => this.find.toggle(cx), this.find.open)))
        .when(Boolean(this.code) && !this.preview, el => el.child(headerAction("files-toggle-wrap", "changes-readable/word-wrap",
          this.wrap ? "Turn off word wrap" : "Turn on word wrap", t, (_e, cx) => this.toggleWrap(cx), this.wrap)))
        .when(Boolean(this.markdown), el => el.child(headerAction("files-toggle-preview",
          this.preview ? "files/file" : "workspace-chrome/file-text", this.preview ? "Show source" : "Markdown preview", t,
          (_e, cx) => {
            this.preview = !this.preview;
            this.updateFindTarget();
            if (!this.find.open) this.handle.focus();
            cx.notify();
          })))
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
