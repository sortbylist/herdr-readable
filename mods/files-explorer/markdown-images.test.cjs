// node mods/files-explorer/markdown-images.test.cjs
const assert = require("node:assert/strict");

(async () => {
  const { segments, resolveImage, dirname } = await import("./markdown-images.js");

  assert.deepEqual(segments("![a](preview.png)\ntext", "D:/repo/docs"), [
    { kind: "image", alt: "a", src: "preview.png", path: "D:/repo/docs/preview.png", offset: 0 },
    { kind: "text", text: "text", offset: 18 },
  ]);

  assert.equal(resolveImage("D:/repo", "C:\\shots\\a b.png"), "C:\\shots\\a b.png");
  assert.equal(resolveImage("D:/repo", "/abs/a.png"), "/abs/a.png");
  assert.equal(resolveImage("D:/repo", "sub/a%20b.png"), "D:/repo/sub/a b.png");
  assert.equal(resolveImage("D:/repo", "a.png?raw=1#frag"), "D:/repo/a.png");
  assert.equal(resolveImage("D:/repo", "https://e.com/a.png"), null);
  assert.equal(resolveImage("D:/repo", "data:image/png;base64,AA"), null);

  // Indented, linked and titled block images are images; inside a fence and inline ones are not.
  const doc = ["```", "![code](a.png)", "```", "  [![link](b.png)](x)", "inline ![c](c.png) here", "![t](d.png \"t\")"].join("\n");
  assert.deepEqual(segments(doc, "D:/r").filter(p => p.kind === "image").map(p => p.src), ["b.png", "d.png"]);

  assert.equal(dirname("D:/repo/docs/a.md"), "D:/repo/docs");
  assert.equal(dirname("/home/u/a.md"), "/home/u");
  console.log("markdown-images ok");
})();
