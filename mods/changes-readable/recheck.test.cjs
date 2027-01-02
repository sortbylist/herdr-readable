// Verify manual refresh / expand rechecking feedback without disturbing silent 60s polling.
const assert = require("node:assert/strict");
const { registerHooks } = require("node:module");

const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
};

const state = {
  activeSpace: { id: "sp1", folder: "/ws", machine: null, active: true },
  discoverImpl: async () => ({ repos: [], aliases: [], missing: [], truncated: false }),
  readRepoImpl: async () => ({ files: [], total: 0, staged: 0, hasHead: true, limited: false, branch: "main" }),
  watchResolvers: new Map(),
};

globalThis.__recheckTest = state;

function stubElement(kind, extra = {}) {
  const node = { kind, ...extra, children: [], handlers: {}, paddingRight: 0 };
  const proxy = new Proxy(node, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === "child") return (child) => { target.children.push(child); return proxy; };
      if (prop === "children") return (list) => { target.children.push(...list); return proxy; };
      if (prop === "when") return (cond, fn) => { if (cond) fn(proxy); return proxy; };
      if (prop === "on_click") return (fn) => { target.handlers.click = fn; return proxy; };
      if (prop === "on_mouse_down") return (button, fn) => { target.handlers[button] = fn; return proxy; };
      if (prop === "on_size_change") return (fn) => { target.handlers.resize = fn; return proxy; };
      if (prop === "invisible") return () => { target.hidden = true; return proxy; };
      if (prop === "left" || prop === "right") return (value) => { target[prop] = value; return proxy; };
      if (prop === "id") return (id) => { target.id = id; return proxy; };
      if (prop === "pr") return (width) => { target.paddingRight = width; return proxy; };
      return () => proxy;
    },
  });
  return proxy;
}
globalThis.__stubElement = stubElement;

registerHooks({
  resolve(specifier, context, next) {
    if (["gpui-kit", "gpui-base", "herdr"].includes(specifier)) {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    if (specifier === "./git.js") return { url: "stub:git", shortCircuit: true };
    if (specifier === "./repo-discovery.js") return { url: "stub:discovery", shortCircuit: true };
    if (["./content-find.js", "./diff-view.js", "./input-paste.js",
      "./image-preview.js", "./markdown-body.js", "./markdown-images.js"].includes(specifier)) {
      return { url: `stub:${specifier.slice(2)}`, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "stub:gpui-kit") {
      return {
        format: "module", shortCircuit: true,
        source: `
          export class View {}
          export const div = () => globalThis.__stubElement("div");
          export const svg = (src) => globalThis.__stubElement("svg", { src });
        `,
      };
    }
    if (url === "stub:gpui-base") {
      return {
        format: "module", shortCircuit: true,
        source: `
          const el = (k) => () => globalThis.__stubElement(k);
          export const v_flex = el("v_flex");
          export const h_flex = el("h_flex");
          export const v_resizable = el("v_resizable");
          export const resizable_panel = el("resizable_panel");
          export const v_virtual_list = el("v_virtual_list");
          export const InputState = { new: () => ({ on() {}, value: () => "", set_value() {}, focus() {} }) };
          export const Input = { new: el("Input") };
          export const Popup = { new: el("Popup") };
          export const Scrollbar = { vertical: el("Scrollbar") };
          export const ScrollHandle = { new: () => ({}) };
          export const VirtualListScrollHandle = { new: () => ({ content_size: () => ({ height: 0 }), offset: () => ({ y: 0 }), viewport_size: () => ({ height: 0 }) }) };
          export const TextView = { markdown: (id, text) => globalThis.__stubElement("TextView", { id, text }) };
        `,
      };
    }
    if (url === "stub:herdr") {
      return {
        format: "module", shortCircuit: true,
        source: `
          export const spaces = () => [globalThis.__recheckTest.activeSpace];
          export const readTextFile = async () => "";
          export const watchFolder = (root) => {
            let resolve;
            const p = new Promise(r => { resolve = r; });
            p.cancel = () => resolve([]);
            globalThis.__recheckTest.watchResolvers.set(root, resolve);
            return p;
          };
          export const theme = () => ({ foreground: "#fff", muted: "#888", dim: "#666", hover: "#222", selected: "#333", border: "#444", ansi1: "#f00", ansi2: "#0f0", blocked: "#ff0", accent: "#0af", raised: "#111", popover: "#111", background: "#000", solid: "#0af", solid_foreground: "#fff" });
          export const settings = () => ({ font_size: 13, zoom: 1 });
          export const window = () => ({ active: true, platform: "windows" });
          export const layout = () => ({ id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", active: "changes" }] }] });
          export const props = () => globalThis.__recheckTest.overlay?.props ?? {};
          export const pickFolder = async () => null;
          export const layoutOptions = () => ({ popup_views: true });
          export const openOverlay = options => { globalThis.__recheckTest.overlay = options; };
          export const closeOverlay = () => { globalThis.__recheckTest.overlay = null; };
          export const appHome = () => "";
          export const notify = () => {};
          export const exec = async () => ({ code: 0 });
          export const run = () => {};
          export const shared = () => null;
          export const setShared = () => {};
        `,
      };
    }
    if (url === "stub:git") {
      return {
        format: "module", shortCircuit: true,
        source: `
          export const readRepo = (...args) => globalThis.__recheckTest.readRepoImpl(...args);
          export const diff = async () => ({ code: 0, stdout: "@@ -1 +1 @@\\n-old\\n+new" });
          export const addableRoots = () => [];
          export const log = async () => [];
        `,
      };
    }
    if (url === "stub:discovery") {
      return {
        format: "module", shortCircuit: true,
        source: `
          export const discover = (...args) => globalThis.__recheckTest.discoverImpl(...args);
          export const nativeWindows = () => false;
        `,
      };
    }
    if (url === "stub:content-find.js") {
      return { format: "module", shortCircuit: true, source: "export class ContentFind { constructor() { this.open = false; } hide() {} setTarget() {} bind(el) { return el; } }" };
    }
    if (url === "stub:diff-view.js") {
      return { format: "module", shortCircuit: true, source: "export class DiffView { constructor() { this.rows = []; this.selectedRows = new Set(); } setLines() {} reveal() {} }" };
    }
    if (url === "stub:input-paste.js") {
      return { format: "module", shortCircuit: true, source: "export const withInputPaste = (_id, _v, _i, el) => el;" };
    }
    if (url === "stub:image-preview.js") {
      return { format: "module", shortCircuit: true, source: `
        export const imageCache = () => ({});
        export const imagePath = path => /\\.(svg|png)$/i.test(path);
        export class ImageViewport { reset() {} controls() { return globalThis.__stubElement("zoom"); } }
        export const loadImage = async path => ({ source: path });
      ` };
    }
    if (url === "stub:markdown-body.js") {
      return { format: "module", shortCircuit: true, source: "export const loadImages = () => {}; export const markdownBody = () => globalThis.__stubElement('md');" };
    }
    if (url === "stub:markdown-images.js") {
      return { format: "module", shortCircuit: true, source: "export const dirname = () => ''; export const markdownFindTarget = () => ({}); export const previewBlocks = () => []; export const segments = () => [];" };
    }
    return next(url, context);
  },
});

function makeCx() {
  const cx = {
    focus_handle: () => ({ focus() {} }),
    timer: { every() {}, after() {} },
    notify() {},
    stop_propagation() {},
    write_to_clipboard(text) { state.clipboard = text; },
    sleep: () => Promise.resolve(),
    spawn(fn) { Promise.resolve().then(() => fn(cx)); },
    async flush(rounds = 6) {
      for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r));
    },
  };
  return cx;
}

function collectTexts(node, out = []) {
  if (!node) return out;
  if (typeof node === "string") { out.push(node); return out; }
  if (typeof node.text === "string") out.push(node.text);
  for (const child of node.children ?? []) collectTexts(child, out);
  return out;
}

function findById(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findById(child, id);
    if (found) return found;
  }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

(async () => {
  const { default: Git } = await import("./main.js");
  const repoA = { key: "a", root: "/ws/a", name: "a", branch: "main", kind: "main", on: null };
  const repoB = { key: "b", root: "/ws/b", name: "b", branch: "main", kind: "main", on: null };
  const themeObj = { foreground: "#fff", muted: "#888", dim: "#666", hover: "#222", selected: "#333", border: "#444", ansi1: "#f00", ansi2: "#0f0", blocked: "#ff0", accent: "#0af" };

  // 1. Manual refresh: hides count & shows "Checking changes…" for empty expanded repo,
  //    preserves files for non-empty repo, and does NOT mark collapsed or History-mode repos.
  {
    const cx = makeCx();
    const view = new Git();
    view.init({}, cx);
    state.discoverImpl = async () => ({ repos: [repoA, repoB], aliases: [], missing: [], truncated: false });
    state.readRepoImpl = async (repo) => repo.key === "a"
      ? { files: [], total: 0, staged: 0, hasHead: true, limited: false, branch: "main" }
      : { files: [{ path: "x.js", letter: "M", staged: false, unstaged: true }], total: 1, staged: 0, hasHead: true, limited: false, branch: "main" };

    view.tick(cx);
    await cx.flush();
    // Expand A only; B remains collapsed.
    view.expandedRepos.add("a");
    view.tick(cx);
    await cx.flush();
    assert.equal(view.status.get("a").total, 0);
    assert.equal(view.rechecking.size, 0);

    // Pause next scan of A so we can inspect UI mid-refresh.
    const scanA = deferred();
    state.readRepoImpl = () => scanA.promise;
    view.refresh(cx, true);
    assert.equal(view.rechecking.get("a"), "waiting");
    assert.equal(view.rechecking.has("b"), false, "collapsed repo B must not be marked rechecking");

    const headerWhile = collectTexts(view.repoHeader(repoA, 0, themeObj, cx));
    const bodyWhile = collectTexts({ children: view.repoBody(repoA, 0, themeObj, cx) });
    assert.ok(!headerWhile.includes("0"), "count 0 should be hidden while rechecking");
    assert.ok(bodyWhile.some(t => t.includes("Checking changes…")), "empty repo should show Checking changes… while rechecking");

    scanA.resolve({ files: [], total: 0, staged: 0, hasHead: true, limited: false, branch: "main" });
    await cx.flush();
    assert.equal(view.rechecking.size, 0);
    const headerAfter = collectTexts(view.repoHeader(repoA, 0, themeObj, cx));
    const bodyAfter = collectTexts({ children: view.repoBody(repoA, 0, themeObj, cx) });
    assert.ok(headerAfter.includes("0"), "count 0 should reappear after scan");
    assert.ok(bodyAfter.some(t => t.includes("No uncommitted changes")));

    // Non-empty repo preserves file list while hiding header count during manual refresh.
    view.expandedRepos.add("b");
    state.readRepoImpl = async () => ({
      files: [{ path: "x.js", letter: "M", staged: false, unstaged: true }],
      total: 1, staged: 0, hasHead: true, limited: false, branch: "main",
    });
    view.tick(cx);
    await cx.flush();
    const header = () => view.repoHeader(repoB, 0, themeObj, cx).children;
    const actions = children => children.map(child => child.id).filter(id => typeof id === "string");
    const branchIcon = "mods/workspace-chrome/git-branch.svg";
    const checkBranch = () => {
      const children = header();
      assert.equal(children[0].children.length, 1);
      assert.equal(children[1].children[1].hidden, true);
      assert.deepEqual([children[2].left, children[2].right], [24, 6]);
      assert.equal(children[2].children[0].src, branchIcon);
      assert.deepEqual(collectTexts(children[2]), ["main"]);
    };
    view.expandedRepos.delete("b");
    view.repoHeader(repoB, 0, themeObj, cx).handlers.resize({ height: 46 }, cx);
    checkBranch();
    const submodule = view.repoHeader({ ...repoB, kind: "submodule" }, 16, themeObj, cx).children;
    assert.equal(submodule[0].children[1].src, "mods/workspace-chrome/layers.svg");
    assert.equal(submodule[2].left, 59);
    assert.equal(submodule[2].children[0].src, branchIcon);
    view.expandedRepos.add("b");
    checkBranch();
    const normal = header();
    assert.deepEqual(actions(normal), ["git-stage-all-b"]);
    assert.equal(normal[1].paddingRight, 28);
    view.hoveredRepo = "b";
    checkBranch();
    const hovered = header();
    assert.deepEqual(actions(hovered), ["git-repo-folders-b", "git-stage-all-b"]);
    assert.equal(hovered[1].paddingRight, 0);
    view.hoveredRepo = null;
    view.repoHeader(repoB, 0, themeObj, cx).handlers.resize({ height: 30 }, cx);
    assert.deepEqual(collectTexts(header()[1]), ["b", "main"]);
    assert.equal(header()[1].children[1].children[0].src, branchIcon);
    assert.equal(header()[1].children[1].hidden === true, false);

    const scanB = deferred();
    state.readRepoImpl = (repo) => repo.key === "b" ? scanB.promise : Promise.resolve({ files: [], total: 0, staged: 0, hasHead: true, limited: false, branch: "main" });
    view.refresh(cx, true);
    const headerB = collectTexts(view.repoHeader(repoB, 0, themeObj, cx));
    const bodyB = collectTexts({ children: view.repoBody(repoB, 0, themeObj, cx) });
    assert.ok(!headerB.includes("1"), "non-empty repo count should be hidden while rechecking");
    assert.ok(bodyB.includes("x.js"), "non-empty repo file list must stay visible while rechecking");
    scanB.reject(new Error("boom"));
    await cx.flush();
    assert.equal(view.rechecking.has("b"), false, "failed scan must still clear rechecking");

    // History mode manual refresh must NOT mark repos as rechecking.
    view.mode = "history";
    view.refresh(cx, true);
    assert.equal(view.rechecking.size, 0, "History-mode refresh must not mark rechecking");
    await cx.flush();
  }

  // 2. Single-repo expand marks rechecking; collapse clears it; top-level expand respects 60s cooldown.
  {
    const cx = makeCx();
    const view = new Git();
    view.init({}, cx);
    state.discoverImpl = async () => ({ repos: [repoA, repoB], aliases: [], missing: [], truncated: false });
    state.readRepoImpl = async () => ({ files: [], total: 0, staged: 0, hasHead: true, limited: false, branch: "main" });
    view.tick(cx);
    await cx.flush();

    // First expand all: both due -> both rechecking, then cleared.
    view.setGroupsExpanded(true, cx);
    assert.equal(view.rechecking.get("a"), "scanning");
    assert.equal(view.rechecking.get("b"), "scanning");
    await cx.flush();
    assert.equal(view.rechecking.size, 0);

    // Collapse all then expand all within 60s cooldown: neither rechecking.
    view.setGroupsExpanded(false, cx);
    view.setGroupsExpanded(true, cx);
    assert.equal(view.rechecking.size, 0, "expand within 60s cooldown must not recheck");

    // Expire A only, collapse all, then expand all: only A is rechecking.
    view.setGroupsExpanded(false, cx);
    view.due.set("a", Date.now() - 1);
    const scanA = deferred();
    state.readRepoImpl = () => scanA.promise;
    view.setGroupsExpanded(true, cx);
    assert.equal(view.rechecking.get("a"), "scanning");
    assert.equal(view.rechecking.has("b"), false);

    // Collapsing A while scanning clears rechecking.
    view.repoHeader(repoA, 0, themeObj, cx).handlers.click({}, cx);
    assert.equal(view.rechecking.has("a"), false, "collapsing a repo clears rechecking");
    scanA.resolve({ files: [], total: 0, staged: 0, hasHead: true, limited: false, branch: "main" });
    await cx.flush();

    // Clicking A to expand again always marks rechecking.
    const scanA2 = deferred();
    state.readRepoImpl = () => scanA2.promise;
    view.repoHeader(repoA, 0, themeObj, cx).handlers.click({}, cx);
    assert.equal(view.rechecking.get("a"), "scanning");
    scanA2.resolve({ files: [], total: 0, staged: 0, hasHead: true, limited: false, branch: "main" });
    await cx.flush();
    assert.equal(view.rechecking.size, 0);
  }

  // 3. Silent 60s background poll & watch race with manual refresh.
  {
    const cx = makeCx();
    const view = new Git();
    view.init({}, cx);
    state.discoverImpl = async () => ({ repos: [repoA], aliases: [], missing: [], truncated: false });
    state.readRepoImpl = async () => ({ files: [], total: 0, staged: 0, hasHead: true, limited: false, branch: "main" });
    view.tick(cx);
    await cx.flush();
    view.expandedRepos.add("a");
    view.tick(cx);
    await cx.flush();

    // Background 60s poll: due expires, tick scans silently without rechecking.
    const bgScan = deferred();
    state.readRepoImpl = () => bgScan.promise;
    view.due.set("a", Date.now() - 1);
    view.tick(cx);
    assert.equal(view.pending.has("a"), true);
    assert.equal(view.rechecking.has("a"), false, "60s background poll must stay silent");

    // While bgScan is in flight, user clicks manual refresh and watcher fires!
    const freshScan = deferred();
    let calls = 0;
    state.readRepoImpl = () => (++calls === 1 ? freshScan.promise : Promise.resolve({ files: [], total: 0, staged: 0, hasHead: true, limited: false, branch: "main" }));
    view.refresh(cx, true);
    assert.equal(view.rechecking.get("a"), "waiting");
    // Simulate filesystem watcher waking up before bgScan finishes.
    const wakeWatch = state.watchResolvers.get(repoA.root);
    if (wakeWatch) wakeWatch(["/ws/a/file.txt"]);
    // Now stale bgScan finishes: rechecking must NOT clear and freshScan must start immediately.
    bgScan.resolve({ files: [], total: 0, staged: 0, hasHead: true, limited: false, branch: "main" });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(view.rechecking.has("a"), true, "stale scan finishing must not clear rechecking from manual refresh");
    freshScan.resolve({ files: [], total: 0, staged: 0, hasHead: true, limited: false, branch: "main" });
    await cx.flush();
    assert.equal(view.rechecking.size, 0, "fresh scan clears rechecking");

    // Space switch clears rechecking and does not restore it from spaceViews.
    view.rechecking.set("a", "waiting");
    state.activeSpace = { id: "sp2", folder: "/ws2", machine: null, active: true };
    view.reset(JSON.stringify({ cwd: "/ws2", on: null, space: "sp2" }), "sp2");
    assert.equal(view.rechecking.size, 0);
    state.activeSpace = { id: "sp1", folder: "/ws", machine: null, active: true };
    view.reset(JSON.stringify({ cwd: "/ws", on: null, space: "sp1" }), "sp1");
    assert.equal(view.rechecking.size, 0, "spaceViews must not restore rechecking");
  }

  {
    const cx = makeCx();
    const view = new Git();
    view.init({}, cx);
    const svg = { path: "icon.SVG", letter: "M" };
    const png = { path: "icon.png", letter: "M" };
    view.reset(JSON.stringify({ cwd: "/ws", on: null, space: "sp1" }), "sp1");
    view.repos = [repoA];
    view.status.set(repoA.key, { files: [svg, png], hasHead: true });
    view.pick(repoA.key, svg.path, cx);
    await cx.flush();
    assert.equal(view.image.source, "/ws/a/icon.SVG");
    const toolbar = () => view.previewToolbar(themeObj, repoA, svg, cx).children;
    const toggle = () => toolbar().find(button => button.id === "git-toggle-svg").handlers.click({}, cx);
    assert.ok(toolbar().some(button => button.kind === "zoom"));
    assert.ok(!toolbar().some(button => button.id === "git-find"));
    toggle();
    await cx.flush();
    assert.match(view.diffSource, /\+new/);
    assert.ok(toolbar().some(button => button.id === "git-find"));
    assert.ok(!toolbar().some(button => button.kind === "zoom"));
    toggle();
    await cx.flush();
    assert.equal(view.image.source, "/ws/a/icon.SVG");
    toggle();
    view.pick(repoA.key, png.path, cx);
    await cx.flush();
    assert.equal(view.image.source, "/ws/a/icon.png");
    assert.ok(!view.previewToolbar(themeObj, repoA, png, cx).children.some(button => button.id === "git-toggle-svg"));
  }

  {
    const { displayPath, explorerMenu } = await import("./explorer-row.js");
    const cx = makeCx();
    const view = new Git();
    view.init({}, cx);
    const repo = { ...repoA, root: "D:\\git\\project" };
    const path = "D:\\git\\project\\docs\\图 1.svg";
    assert.equal(displayPath("D:/git\\project/docs/./图 1.svg"), path);
    assert.equal(displayPath("D:/"), "D:\\");
    assert.equal(displayPath("//server/share/dir/../file"), "\\\\server\\share\\file");
    assert.equal(displayPath("/home/dev/repo/../图 1.svg", "remote"), "/home/dev/图 1.svg");
    assert.equal(displayPath("/tmp/dir/a\\b", "remote"), "/tmp/dir/a\\b");
    const folder = { path: "docs", name: "docs", files: [], folders: new Map() };
    view.status.set(repo.key, { files: [], tree: { files: [], folders: new Map([["docs", folder]]) } });
    const row = view.repoBody(repo, 0, themeObj, cx).find(item => typeof item.id === "string" && item.id.startsWith("git-folder-"));
    row.handlers.right({}, cx);
    assert.deepEqual(state.overlay.props, { path: "D:\\git\\project\\docs", name: "docs", mode: "folder", explorer: true });
    assert.ok(!view.expandedFolders.get(repo.key)?.has("docs"));
    const file = { letter: "D", path: "docs/图 1.svg" };
    view.changeFileRow(repo, { file, name: "图 1.svg" }, 0, themeObj, cx).handlers.right({}, cx);
    assert.deepEqual(state.overlay.props, { path, name: "图 1.svg", mode: "parent", explorer: true });
    const { default: ExplorerMenu } = await import("../explorer-menu/main.js");
    const menu = new ExplorerMenu();
    menu.init({}, cx);
    assert.ok(findById(menu.render(), "open-in-explorer"));
    findById(menu.render(), "copy-name").handlers.click({}, cx);
    assert.equal(state.clipboard, "图 1.svg");
    assert.equal(state.overlay, null);
    explorerMenu("/home/dev/docs/图 1.svg", "file", "remote");
    assert.equal(state.overlay.props.explorer, false);
    assert.equal(state.overlay.props.name, "图 1.svg");
    assert.equal(state.overlay.height, 74);
    assert.ok(!findById(menu.render(), "open-in-explorer"));
    findById(menu.render(), "copy-full-path").handlers.click({}, cx);
    assert.equal(state.clipboard, "/home/dev/docs/图 1.svg");
    assert.equal(state.overlay, null);
    view.mode = "history";
    view.popupRequest = { repo, file, commit: { short: "aabbccd", hash: "aabbccdd" } };
    view.viewport = { width: 1200, height: 800 };
    view.popupAt = { x: 0, y: 0 };
    const popup = view.renderPopup(cx);
    assert.ok(collectTexts(popup).includes(path));
    assert.ok(collectTexts(popup).includes("aabbccd"));
    const copy = findById(popup, "git-popup-copy-path");
    copy.handlers.left({}, cx);
    assert.ok(!view.drag);
    copy.handlers.click({}, cx);
    assert.equal(state.clipboard, path);
  }

  console.log("recheck: manual refresh, expand cooldown, silent poll, watch race, space switch, SVG preview and path menus passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
