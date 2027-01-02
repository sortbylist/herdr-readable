// The popup option must be read where a click happens, not cached by render:
// layoutOptions() is live, but a hidden panel copy does not re-render when
// Settings > Look flips the switch, so a cached value goes stale and clicks
// after a toggle stop opening the popup (and show no diff).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..");
const mods = ["changes-readable", "files-explorer"];

for (const name of mods) {
  const source = fs.readFileSync(join(root, "mods", name, "main.js"), "utf8");
  assert.doesNotMatch(source, /this\.popupViews\s*=/, `${name}: render must not cache popup_views`);
  assert.doesNotMatch(source, /asPopup = this\.popupViews/, `${name}: clicks must read layoutOptions() live`);
  assert.match(source, /asPopup = layoutOptions\(\)\.popup_views !== false/, `${name}: a click defaults to the live option`);
  assert.match(source, /openPreview\([^)]*cx, true\)\)/, `${name}: the panel's ↖ always opens a popup`);
}

const git = fs.readFileSync(join(root, "mods", "changes-readable", "main.js"), "utf8");
const files = fs.readFileSync(join(root, "mods", "files-explorer", "main.js"), "utf8");
assert.match(files, /\.child\(this\.file \? "Files" : folderName\)/);
assert.match(files, /treeAction\("files-search-paths"/);
assert.match(git, /this\.svgToggle\("git-popup-toggle-svg", t\)/);
assert.match(git, /this\.markdownToggle\("git-toggle-preview", t\)/);
assert.match(git, /this\.markdownToggle\("git-popup-toggle-preview", t\)/);
assert.doesNotMatch(git, /action\("git-popup-(?:diff|markdown)"/);
const popupButtons = git.match(/"git-popup-(?:find|wrap|toggle-preview|panel|close)"/g);
assert.deepEqual(popupButtons, ["find", "wrap", "toggle-preview", "panel", "close"].map(name => `"git-popup-${name}"`));
assert.match(git, /\.when\(!showingImage && !showingMarkdown, \(el\) => el\.child\(action\("git-popup-wrap"/);
assert.doesNotMatch(git.slice(git.indexOf(String.fromCharCode(34)+"git-popup-find"+String.fromCharCode(34)), git.indexOf(String.fromCharCode(34)+"git-popup-toggle-preview"+String.fromCharCode(34))), /div\(\)/);
assert.match(git, /markdownFindTarget\(preview, this\.markdownScroll\)/);
assert.match(git, /markdownBody\(blocks \?\? parts, t,[\s\S]*?\.track_scroll\(this\.markdownScroll\)/);
const diff = fs.readFileSync(join(root, "mods", "changes-readable", "diff-view.js"), "utf8");
assert.match(diff, /when\(wrap, el => el\.overflow_y_scrollbar\(\)\)/);
assert.match(diff, /when\(!wrap, el => el\.overflow_scrollbar\(\)\.mode\("always"\)\)/);
assert.match(diff, /this\.renderRow\([^\n]+\)\s*\.when\(!wrap, el => el\.min_w\(width\)\)/);
assert.doesNotMatch(git, /this\.openCommitPreview\(repo,/, "changes-readable: a History file row must not pass an undefined repo");
assert.match(git, /openCommitPreview\(this\.repoFor\(this\.history\.selected\?\.repoKey\)/, "changes-readable: a History file row resolves its repo");
assert.match(git, /commit-open-popup[\s\S]{0,400}?cx, true\)/, "changes-readable: a History ↖ opens a popup");
assert.match(git, /loadPopupMarkdown[\s\S]{0,600}?dirname\(`\$\{repo\.root\}\/\$\{path\}`\)/,
  "changes-readable: History Markdown resolves local images against the repo root");
assert.doesNotMatch(git, /\.when\(Boolean\(layer\) && this\.mode === "changes"/,
  "changes-readable: History Markdown image layer also shows the back button");
const layout = JSON.parse(fs.readFileSync(join(root, "layouts", "herdr-readable.json"), "utf8"));
assert.deepEqual(layout.options.popup_views,
  { kind: "switch", label: "Open views in a popup",
    description: "Files, changes and commit files open in a large floating window instead of the side panel; drag it by its title bar, resize it from the bottom-right corner, and click outside it to close.",
    default: true });

// The large preview is a full-window dialog overlay with a movable, resizable panel inside it:
// clicks outside the panel close it without reaching the view beneath, and the panel itself
// lets text selection start normally.
for (const name of mods) {
  const source = fs.readFileSync(join(root, "mods", name, "main.js"), "utf8");
  assert.match(source, /openOverlay\(\{ mod: "[a-z-]+", kind: "dialog", frame: "none",[\s\S]{0,40}?width: 1, height: 1/,
    `${name}: the popup covers the whole window as a frameless dialog`);
  assert.match(source, /cursor_nwse_resize/, `${name}: the popup has a corner resize grip`);
  assert.match(source, /blocks: previewBlocks\(parts\)/, `${name}: Markdown preview precomputes blocks before find scrolls`);
  const popup = source.split("  renderPopup(cx) {")[1].split("\n  }")[0];
  const panel = popup.split("const panel = box")[1].split(".child(h_flex()")[0];
  const veil = popup.split("const root = div()")[1];
  assert.doesNotMatch(panel + veil, /\.on_mouse_down\(/, `${name}: the panel and veil must let text selection start`);
  assert.match(panel, /\.on_mouse_down_out\([\s\S]*?button !== "left" && button !== "right"[\s\S]*?cx\.stop_propagation\(\);\s*closeOverlay\(this\.overlay\);/,
    `${name}: only left or right presses outside the panel close it without reaching the files`);
  assert.match(veil, /\.on_action\("overlay\.close"/, `${name}: the dialog handles Escape before closing`);
  assert.match(popup, /this\.drag = \{ move: true/, `${name}: the title bar moves the panel`);
  assert.match(popup, /\.text_ellipsis_middle\(\).*\.tooltip\(label\)\.child\(label\)/);
  assert.match(popup, /popup-copy-path[\s\S]*?cx\.write_to_clipboard\(label\)/);
  // A move that arrives with no button held means the release happened off-window: end the drag.
  assert.match(source, /if \(event\.pressed_button !== "left"\) \{/, `${name}: a stranded drag ends`);
  // Each popup copy gets fresh props (its overlay id) and so its own localStorage; only shared()
  // reaches the next popup.
  assert.match(source, /const storedPopupSize = \(\) => \{\s*const size = shared\(POPUP_SIZE_KEY\);/,
    `${name}: the saved size is read from shared state`);
  assert.match(source, /setShared\(POPUP_SIZE_KEY, this\.popupSize\)/, `${name}: a resize is saved to shared state`);
  assert.match(source, /setShared\(POPUP_AT_KEY, this\.popupAt\)/, `${name}: a move is saved to shared state`);
  assert.doesNotMatch(source, /localStorage\.setItem\(POPUP_(?:SIZE|AT)_KEY/, `${name}: popup state is not written to a per-copy store`);
  // acceptPreview runs from render(), which may not focus, blur or notify: the panel hand-off
  // must be deferred to a task. The lookahead keeps the match inside acceptPreview's own body.
  assert.match(source, /acceptPreview\(cx\) \{(?:(?!\n  \})[\s\S])*?cx\.timer\.after\(0, cx =>/,
    `${name}: showing in the panel is deferred out of render`);
  // One popup, not two: a Markdown picture raises a layer inside it, with a back button; the file
  // stays mounted underneath so coming back keeps its spot. Nothing opens the old image-viewer dialogs.
  assert.match(source, /onImage: \(asset, title, cx\) => this\.showImageLayer\(asset, title, cx\)/,
    `${name}: a Markdown picture opens in the same popup`);
  assert.equal(source.match(/this\.imageViewport\.controls\(t\)/g)?.length, 2,
    `${name}: panel and popup both offer zoom controls`);
  assert.match(source, /this\.imageLayer/,
    `${name}: the picture is a layer over the file`);
  assert.match(source, /"Back to the file"/, `${name}: the picture layer can go back`);
  assert.doesNotMatch(source + fs.readFileSync(join(root, "mods", name, "markdown-body.js"), "utf8"),
    /image-viewer", kind: "dialog"/, `${name}: no second image dialog`);
  // Pictures another copy already decoded travel with the hand-off, so moving a file to the panel
  // does not read them again.
  assert.match(source, /images: imageCache\(this\.markdownImages\)/, `${name}: the panel hand-off carries decoded pictures`);
}

// The popup's ↘ puts the file into the side panel on the right: point down-right (shrink and dock),
// not up-right (which reads as pop out / enlarge), so the two buttons are a diagonal pair.
for (const name of mods) {
  const source = fs.readFileSync(join(root, "mods", name, "main.js"), "utf8");
  assert.match(source, new RegExp(`"${name}/arrow-down-right", "Show in the side panel"`),
    `${name}: the popup's ↘ shrinks the file into the side panel`);
  assert.doesNotMatch(source, /arrow-up-right/, `${name}: no popup button points up-right`);
  assert.ok(fs.existsSync(join(root, "mods", name, "arrow-down-right.svg")), `${name}: the ↘ icon exists`);
}
// Git's Changes view starts with nothing selected: a preview opens on a click (popup or inline),
// and a close button takes it away with the split.
const gitChanges = fs.readFileSync(join(root, "mods", "changes-readable", "main.js"), "utf8");
assert.doesNotMatch(gitChanges, /autoOpened/, "changes-readable: no file is selected on load");
assert.match(gitChanges, /"git-close-preview", "workspace-chrome\/x", "Close preview"/,
  "changes-readable: the inline preview can be closed");

// The Herdr runtime's sha256 reads a typed array as empty, and Buffer.toString returns "" whatever
// the encoding, so a hash over the bytes alone would give every image the same name and loadImage
// would hand back whichever file that name matched. The hash goes over the base64 text.
for (const name of mods) {
  const preview = fs.readFileSync(join(root, "mods", name, "image-preview.js"), "utf8");
  assert.match(preview, /createHash\("sha256"\)\.update\(base64\)/, `${name}: the image cache hash is taken over text`);
  assert.doesNotMatch(preview, /update\(bytes/, `${name}: the image cache hash never sees the Buffer`);
}

// Keep the duplicated preview helpers in sync across both mods.
for (const sharedFile of ["markdown-body.js", "markdown-images.js", "image-preview.js", "image-size.js", "explorer-row.js"]) {
  const a = fs.readFileSync(join(root, "mods", "changes-readable", sharedFile), "utf8");
  const b = fs.readFileSync(join(root, "mods", "files-explorer", sharedFile), "utf8");
  assert.equal(a, b, `mods/changes-readable/${sharedFile} and mods/files-explorer/${sharedFile} must stay identical`);
}

console.log("popup views: option is live, both panels open popups from a click, History too");
