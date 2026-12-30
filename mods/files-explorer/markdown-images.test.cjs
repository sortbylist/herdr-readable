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

  // Indented, linked and titled block images are images; inside a fence (including nested fences) and inline ones are not.
  const doc = ["````", "```", "![nested](n.png)", "```", "````", "```", "![code](a.png)", "```", "  [![link](b.png)](x)", "inline ![c](c.png) here", "![t](d.png \"t\")"].join("\n");
  assert.deepEqual(segments(doc, "D:/r").filter(p => p.kind === "image").map(p => p.src), ["b.png", "d.png"]);

  assert.equal(dirname("D:/repo/docs/a.md"), "D:/repo/docs");
  assert.equal(dirname("/home/u/a.md"), "/home/u");
  assert.equal(dirname("README.md"), "");
  assert.equal(resolveImage("", "a.png"), "a.png");

  const text = "# 目录😀\n\n前文\n\n~~~js\n\n# 代码\n~~~\n\n![截图](a.png)\n\n后文\n## 末尾";
  for (const path of ["./markdown-images.js", "../changes-readable/markdown-images.js"]) {
    const preview = await import(path);
    const markdown = { text, parts: preview.segments(text) };
    const items = [];
    const target = preview.markdownFindTarget(markdown, { scroll_to_item: index => items.push(index) });
    for (const word of ["目录", "前文", "代码", "截图", "后文", "末尾", "后文", "前文"]) {
      target.select({ start: text.indexOf(word) });
    }
    assert.deepEqual(items, [0, 1, 2, 3, 4, 5, 4, 1], path);
    assert.equal(markdown.blocks[3], markdown.parts[1]);
    for (const block of markdown.blocks) {
      if (block.kind === "text") assert.equal(text.slice(block.offset, block.offset + block.text.length), block.text);
    }
  }
  console.log("markdown-images ok");
})();
