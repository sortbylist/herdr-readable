import { View, div, list, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, TextView, v_virtual_list, v_resizable, resizable_panel } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props } from "herdr";
import { withInputPaste } from "./input-paste.js";
import { canOpenExplorer, explorerMenu } from "./explorer-row.js";
import { imagePath, ImageViewport, loadImage } from "./image-preview.js";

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
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

// Keep room for spacing marks and give wide glyphs at least two columns.
function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
const rowHeight = size => Math.ceil(size * 1.8), charWidth = size => size * 0.64;

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));
const markdownPath = path => /\.(?:md|markdown|mdown|mkd)$/i.test(path ?? "");

function action(id, label, active, t, onClick) {
  return div().id(id).flex_none().px(7).py(3).rounded(5).text_size(11).cursor_pointer()
    .text_color(active ? t.foreground : t.muted).when(active, el => el.bg(t.selected))
    .hover(style => style.bg(t.hover)).on_click(onClick).child(label);
}

// Numbers each diff line once, so a frame only draws the rows on screen.
function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: untab(line.slice(1)) || " " }; }
    return { kind: "", text: line };
  });
}

export default class Changes extends View {
  init(_props, cx) {
    this.setFiles([]); this.folderOverrides = new Set(); this.defaultFolderExpanded = true;
    this.imageViewport = new ImageViewport();
    this.rows = []; this.longest = 0; this.gutterChars = 4; this.message = ""; this.handle = cx.focus_handle();
    this.wrap = localStorage.getItem("diff.wrap") !== "false";
    this.markdown = false;
    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading || this.busy) return;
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

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context) {
    return this.context === context && key() === context.key;
  }

  refresh(cx, force = false) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0 }; this.root = null; this.setFiles([]); this.open = null;
      this.folderOverrides.clear(); this.defaultFolderExpanded = true;
      this.setLines([]); this.message = ""; this.input.set_value(""); this.error = null; this.note = null; this.closed = false; this.limited = false;
      this.markdown = false; this.preview = null; this.image = null; this.imageViewport.reset();
      this.loading = false;
    }
    // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading || this.busy) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (!this.current(context)) return;
        if (top.code !== 0) { this.root = null; this.setFiles([]); this.setLines([]); this.open = null; this.error = "Not a git repository"; return; }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, context, cx);
        const scan = await repoStatus(root, on, request, cx, () => this.context === context);
        if (!scan || !this.current(context)) return;
        const { status, started, pollAt, watchAt } = scan;
        context.lastStatus = started;
        context.pollAt = pollAt;
        context.watchAt = watchAt;
        // A failed scan still answers the edit that asked for it: retrying at once would spin.
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (scan.error) throw scan.error;
        if (status.code !== 0) throw new Error(status.stderr);
        if (request.urgent && request.after > started) context.catchUp = true;
        const entries = status.stdout.split("\0").filter(Boolean), shown = entries.slice(0, 1000);
        const tracked = shown.some(entry => !entry.startsWith("??"));
        const hasHead = tracked && (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
        const stats = {};
        const results = !tracked ? [] : hasHead ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const files = [];
        for (const entry of shown) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          const s = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
          const stat = stats[path] ?? { add: 0, del: 0 };
          files.push({ path, status: s, fresh, ...stat });
        }
        if (!this.current(context)) return;
        this.root = root; this.on = on; this.hasHead = hasHead; this.setFiles(files); this.limited = entries.length > 1000; this.error = null;
        if (this.open && !files.some((f) => f.path === this.open)) {
          this.open = null; this.setLines([]); this.preview = null; this.image = null; this.imageViewport.reset();
        }
        // The first file's diff shows until you pick another.
        if (!this.open && !this.closed && files.length) this.open = files[0].path;
        if (this.open) {
          try { await this.load(this.open, context); }
          catch { if (this.current(context)) this.setLines(["Cannot preview this diff (too large or unreadable)"]); }
        }
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  async load(path, context) {
    const file = this.files.find((f) => f.path === path), root = this.root, on = this.on;
    if (!file) return;
    if (imagePath(path)) {
      const request = this.imageRequest = {};
      const current = () => this.current(context) && this.open === path && this.imageRequest === request;
      try {
        if (file.status === "D") throw new Error("This image was deleted");
        const preview = await loadImage(`${root}/${path}`, on, this.image);
        if (current()) this.image = preview;
      } catch (error) {
        if (current()) this.image = { error: String(error.message ?? error) };
      }
      return;
    }
    let lines;
    if (file.fresh || (!this.hasHead && file.status === "A")) {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", ...(this.hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }
    if (this.current(context) && this.open === path) this.setLines(lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line));
    if (this.markdown && this.current(context) && this.open === path && markdownPath(path)) {
      await this.loadMarkdown(path, context);
    }
  }

  setLines(lines) {
    this.rows = diffRows(lines);
    this.longest = Math.max(0, ...this.rows.map(row => displayColumns(row.text)));
    this.gutterChars = Math.max(4, String(Math.max(0, ...this.rows.map(row => row.number ?? 0))).length);
  }

  async loadMarkdown(path, context) {
    const root = this.root, on = this.on;
    const file = this.files.find(entry => entry.path === path);
    let text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
    if (text === null && file?.status === "D" && this.hasHead) {
      const result = await exec("git", [...READ, "show", `HEAD:${path}`], { cwd: root, on }).catch(() => null);
      if (result?.code === 0) text = result.stdout;
    }
    if (!this.current(context) || this.open !== path || !this.markdown) return;
    this.preview = text === null || text.includes("\0")
      ? { error: "Cannot preview this Markdown file" }
      : { text: text.slice(0, 400000), truncated: text.length > 400000 };
  }

  showMarkdown(show, cx) {
    this.markdown = show;
    const path = this.open, context = this.context;
    if (show && markdownPath(path)) {
      this.preview = null;
      cx.spawn(async cx => {
        await this.loadMarkdown(path, context);
        cx.notify();
      });
    }
    cx.notify();
  }

  pick(path, cx) {
    this.open = this.open === path ? null : path; this.setLines([]); this.note = null; this.preview = null; this.image = null;
    this.imageViewport.reset();
    this.closed = !this.open;
    const context = this.context;
    if (this.open) cx.spawn(async (cx) => {
      try { await this.load(path, context); }
      catch (e) { if (this.current(context) && this.open === path) this.note = `Cannot preview this diff (too large or unreadable): ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  setFiles(files) {
    this.files = files;
    this.tree = { path: "", folders: new Map(), files: [] };
    for (const file of files) {
      const parts = file.path.split("/");
      const name = parts.pop();
      let folder = this.tree;
      for (const part of parts) {
        if (!folder.folders.has(part)) {
          const path = folder.path ? `${folder.path}/${part}` : part;
          folder.folders.set(part, { path, name: part, folders: new Map(), files: [] });
        }
        folder = folder.folders.get(part);
      }
      folder.files.push({ file, name });
    }
  }

  toggleFolder(path, cx) {
    if (!this.folderOverrides.delete(path)) this.folderOverrides.add(path);
    cx.notify();
  }

  setFoldersExpanded(expanded, cx) {
    this.defaultFolderExpanded = expanded;
    this.folderOverrides.clear();
    cx.notify();
  }

  changeFileRow({ file, name }, indent, t) {
    const target = `${this.root}/${file.path}`;
    const statusColor = file.status === "A" ? t.ansi2 : file.status === "D" || file.status === "U" ? t.ansi1 : t.blocked;
    return h_flex().id(`change-${file.path}`).h(28).flex_none().pl(indent).pr(8).gap(8).items_center()
      .rounded(7).cursor_pointer().tooltip(file.path).when(this.open === file.path, row => row.bg(t.selected))
      .hover(style => style.bg(t.hover)).on_click((_e, cx) => this.pick(file.path, cx))
      .when(canOpenExplorer(target, this.on), row => row.on_mouse_down("right", (_event, cx) => {
        cx.stop_propagation();
        explorerMenu(target, file.status === "D" ? "parent" : "file");
      }))
      .child(div().w(14).flex_none().text_size(11).text_color(statusColor).child(file.status))
      .child(div().flex_1().min_w(0).truncate().child(name))
      .when(file.add > 0, row => row.child(div().text_size(11).text_color(t.ansi2).child(`+${file.add}`)))
      .when(file.del > 0, row => row.child(div().text_size(11).text_color(t.ansi1).child(`−${file.del}`)));
  }

  changeRows(t) {
    const rows = [], pending = [{ folder: this.tree, depth: -1 }];
    while (pending.length) {
      const { folder, depth } = pending.pop();
      if (folder.path) {
        const expanded = this.defaultFolderExpanded !== this.folderOverrides.has(folder.path);
        const label = `${expanded ? "Collapse" : "Expand"} ${folder.path}`;
        rows.push(h_flex().id(`changes-folder-${folder.path}`).h(28).flex_none()
          .pl(8 + Math.min(depth, 8) * 16).pr(8).gap(7).items_center().rounded(7).cursor_pointer()
          .accessibility_label(label).tooltip(folder.path).hover(style => style.bg(t.hover))
          .on_click((_e, cx) => this.toggleFolder(folder.path, cx))
          .child(svg(`mods/files/chevron-${expanded ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
          .child(svg("mods/files/folder.svg").size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().child(folder.name)));
        if (!expanded) continue;
      }
      const indent = 27 + Math.min(depth + 1, 8) * 16;
      for (const entry of folder.files) rows.push(this.changeFileRow(entry, indent, t));
      for (const child of [...folder.folders.values()].reverse()) pending.push({ folder: child, depth: depth + 1 });
    }
    return rows;
  }

  commit(cx) {
    if (!this.message.trim() || !this.root || this.busy || this.loading || this.context?.key !== key()) return;
    const root = this.root, on = this.on, context = this.context, message = this.message.trim();
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of [["add", "-A"], ["commit", "-m", message]]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (this.current(context)) { this.message = ""; this.input.set_value(""); }
      } catch (e) { if (this.current(context)) this.note = `Commit failed: ${e}`; }
      finally { this.busy = false; this.refresh(cx, true); cx.notify(); }
    });
    cx.notify();
  }

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 2; }

  diffRow({ kind, number, text }, t, size, wrap) {
    const height = rowHeight(size);
    const row = div().w_full().min_h(height).flex_none().line_height(`${height}px`)
      .when(wrap, el => el.whitespace_normal())
      .when(!wrap, el => el.h(height).whitespace_nowrap());
    if (kind === "@") return row.px(12).bg(t.raised).text_color(t.dim).child(text);
    return row.flex().items_start().gap(10).pr(12)
      .when(kind === "+", el => el.bg(t.ansi2 + "18")).when(kind === "-", el => el.bg(t.ansi1 + "18"))
      .child(div().w(this.gutter(size)).flex_none().text_right().text_color(t.dim).child(number === undefined ? "" : String(number)))
      .child(div().flex_1().min_w(0).child(text));
  }

  diffToolbar(t, canPreview, showingPreview) {
    const label = this.wrap ? "Turn off word wrap" : "Turn on word wrap";
    return h_flex().flex_none().h(29).px(8).gap(3).items_center().border_b(1).border_color(t.border)
      .when(canPreview, el => el
        .child(action("changes-show-diff", "Diff", !showingPreview, t, (_e, cx) => this.showMarkdown(false, cx)))
        .child(action("changes-show-markdown", "Preview", showingPreview, t, (_e, cx) => this.showMarkdown(true, cx))))
      .child(div().flex_1())
      .when(!showingPreview, el => el.child(div().id("changes-toggle-wrap").size(24).flex_none().flex()
        .items_center().justify_center().rounded(5).cursor_pointer().accessibility_label(label).tooltip(label)
        .text_color(this.wrap ? t.foreground : t.muted)
        .when(this.wrap, button => button.bg(t.selected)).hover(style => style.bg(t.hover))
        .on_click((_e, cx) => {
          this.wrap = !this.wrap;
          localStorage.setItem("diff.wrap", String(this.wrap));
          cx.notify();
        })
        .child(svg("mods/changes-readable/word-wrap.svg").size(15))));
  }

  previewBody(t, size, showingPreview) {
    if (imagePath(this.open)) {
      if (this.image?.source) return this.imageViewport.render(this.image.source, t);
      return div().p(12).text_color(t.muted).child(this.image?.error ?? "Loading image…");
    }
    if (showingPreview) {
      if (this.preview?.text) {
        const text = this.preview.text + (this.preview.truncated ? "\n\n_… (preview truncated)_" : "");
        return div().size_full().p(12).child(TextView.markdown(`changes-markdown-${this.open}`, text)
          .size_full().raw_html(false).selectable(true).scrollable(true)
          .on_selection_change((selection, cx) => {
            if (selection?.text) cx.write_to_clipboard(selection.text);
          }));
      }
      return div().p(12).text_color(t.muted)
        .child(this.preview?.error ?? (this.preview ? "Empty Markdown file" : "Loading Markdown…"));
    }
    const rows = this.rows;
    const viewId = `changes-diff-${JSON.stringify([this.on, this.root, this.open, this.wrap])}`;
    if (this.wrap) {
      return div().size_full().relative()
        .child(list(viewId, rows.length, index => String(index),
          index => this.diffRow(rows[index], t, size, true)).size_full())
        .child(Scrollbar.vertical(viewId).absolute().inset_0());
    }
    const innerWidth = Math.ceil(this.longest * charWidth(size)) + this.gutter(size) + 32;
    return div().size_full().relative()
      .child(div().id(`${viewId}-horizontal`).size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(innerWidth).h_full()
          .child(v_virtual_list(viewId, rows.length, rowHeight(size), index => String(index),
            range => rows.slice(range.start, range.end).map(row => this.diffRow(row, t, size, false))).size_full())))
      .child(Scrollbar.vertical(viewId).viewport_from_layout().absolute().inset_0());
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme(), size = settings().font_size, add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const enabled = Boolean(this.message.trim() && this.root && !this.busy && !this.loading);
    const bare = props()?.bare === true;
    const canPreview = markdownPath(this.open);
    const showingPreview = canPreview && this.markdown;
    const changeRows = this.changeRows(t);
    return v_flex().id("changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.pasteOpen) {
          this.pasteOpen = false;
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      })
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(10).gap(6).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).flex_none().child("Changes"))
        .child(div().flex_none().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(`${this.files.length} files`))
        .child(h_flex().flex_1().min_w(0).items_center().justify_end().gap(6).overflow_hidden()
          .child(div().min_w(0).truncate().text_size(11).text_color(t.ansi2).child(`+${add}`))
          .child(div().min_w(0).truncate().text_size(11).text_color(t.ansi1).child(`−${del}`)))
        .when(this.tree.folders.size > 0, el => el.child(h_flex().flex_none().items_center()
          .child(action("changes-expand-all", "Expand All", false, t, (_e, cx) => this.setFoldersExpanded(true, cx)))
          .child(action("changes-collapse-all", "Collapse All", false, t, (_e, cx) => this.setFoldersExpanded(false, cx))))))
      .child(v_resizable("changes-preview-split").flex_1().min_h(0).w_full()
        .child(resizable_panel().size(180).size_range(44)
          .child(v_flex().size_full().min_h(0).overflow_hidden()
            .child(div().flex_1().min_h(0).relative()
              .child(v_flex().id("changes-list").absolute().inset_0().overflow_y_scroll().p(6).children(changeRows)
                .when(!this.files.length, el => el.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : this.root ? "No uncommitted changes" : "No folder")))))
              .child(Scrollbar.vertical("changes-list").absolute().inset_0()))
            .when(this.limited, el => el.child(div().flex_none().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))))
        .child(resizable_panel().size_range(64)
          .child(v_flex().size_full().min_h(0).overflow_hidden()
            .when(Boolean(this.open) && !imagePath(this.open), el => el.child(this.diffToolbar(t, canPreview, showingPreview)))
            .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
              .child(this.previewBody(t, size, showingPreview))
              .when(!this.open && this.files.length > 0, el => el.child(div().absolute().top(6).px(12).text_size(11).text_color(t.dim).child("Select a file to view its changes")))))))
      .when(Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)))
      .child(h_flex().flex_none().p(10).gap(8).border_t(1).border_color(t.border)
        .child(withInputPaste("commit-input", this, this.input,
          div().id("commit-message").w_full().h(32).px(10).flex().items_center().rounded(8)
            .border_1().border_color(this.typing ? t.accent : t.border).cursor_text()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)), t, "bottom_left").flex_1().min_w(0).w_auto())
        .child(div().id("commit").h(32).px(14).flex().items_center().rounded(8).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx) => this.commit(cx)).child(this.busy ? "Committing…" : "Commit")));
  }
}
