const assert = require("node:assert/strict");
const test = require("node:test");

test("bitmap dimensions use the image header, including JPEG metadata and WebP variants", async () => {
  const { bitmapSize } = await import("../mods/changes-readable/image-size.js");
  const expected = { width: 640, height: 480 };
  const png = Buffer.alloc(24);
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(480, 20);
  const bmp = Buffer.alloc(26);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(640, 18);
  bmp.writeInt32LE(-480, 22);
  const gif = Buffer.from("4749463839618002e001", "hex");
  const jpeg = Buffer.from("ffd8ffe100040000ffc200080801e0028001", "hex");
  for (const [format, bytes] of [["png", png], ["bmp", bmp], ["gif", gif], ["jpg", jpeg]]) {
    assert.deepEqual(bitmapSize(bytes, format), expected);
  }
  const webp = Buffer.alloc(30);
  webp.write("VP8X", 12);
  webp.writeUIntLE(639, 24, 3);
  webp.writeUIntLE(479, 27, 3);
  assert.deepEqual(bitmapSize(webp, "webp"), expected);
  webp.write("VP8L", 12);
  webp.writeUInt32LE(639 + (479 << 14), 21);
  assert.deepEqual(bitmapSize(webp, "webp"), expected);
  webp.write("VP8 ", 12);
  webp.writeUInt16LE(640, 26);
  webp.writeUInt16LE(480, 28);
  assert.deepEqual(bitmapSize(webp, "webp"), expected);
  assert.equal(bitmapSize(jpeg.subarray(0, 12), "jpg"), null);
});

test("WebP preview surrounds a static frame without changing its compressed pixels", async () => {
  const { paddedWebp, bitmapSize, WEBP_PADDING } = await import("../mods/changes-readable/image-size.js");
  const chunk = (name, data) => {
    const header = Buffer.alloc(8);
    header.write(name);
    header.writeUInt32LE(data.length, 4);
    return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
  };
  const webp = (...chunks) => chunk("RIFF", Buffer.concat([Buffer.from("WEBP"), ...chunks]));
  const size = { width: 960, height: 256 };
  const profile = chunk("ICCP", Buffer.from([1, 2, 3]));
  const alpha = chunk("ALPH", Buffer.from([0, 1, 2]));
  const frame = chunk("VP8 ", Buffer.from([3, 4, 5, 6]));
  const preview = Buffer.from(paddedWebp(webp(profile, alpha, frame), size));
  assert.deepEqual(bitmapSize(preview, "webp"), { width: 964, height: 260 });
  assert.equal(preview.readUInt32LE(4), preview.length - 8);
  assert.deepEqual(preview.subarray(30, 30 + profile.length), profile);
  const start = preview.indexOf("ANMF");
  assert.equal(preview.readUIntLE(start + 8, 3) * 2, WEBP_PADDING);
  assert.equal(preview.readUIntLE(start + 11, 3) * 2, WEBP_PADDING);
  assert.equal(preview.readUIntLE(start + 14, 3) + 1, size.width);
  assert.equal(preview.readUIntLE(start + 17, 3) + 1, size.height);
  assert.deepEqual(preview.subarray(start + 24), Buffer.concat([alpha, frame]));
  assert.equal(paddedWebp(preview, size), null);
  assert.equal(paddedWebp(webp(frame).subarray(0, 21), size), null);
  assert.equal(paddedWebp(webp(frame), { width: 16384, height: 12 }), null);
  const lossless = chunk("VP8L", Buffer.from([47, 0, 0, 0, 0]));
  assert.deepEqual(Buffer.from(paddedWebp(webp(lossless), size)).subarray(68), lossless);
});

test("fit never enlarges and reports the actual scale against the original", async () => {
  const { fitPercent, percentLabel } = await import("../mods/files-explorer/image-size.js");
  const bounds = { width: 800, height: 400 };
  assert.equal(fitPercent({ width: 24, height: 24 }, bounds), 100);
  assert.equal(fitPercent({ width: 1600, height: 200 }, bounds), 50);
  assert.equal(percentLabel(fitPercent({ width: 1600, height: 1200 }, bounds)), "33.3%");
  assert.equal(percentLabel(fitPercent({ width: 8000, height: 8000 }, bounds)), "5%");
});

test("SVG intrinsic size and scaled copies preserve the viewBox and artwork", async () => {
  const { svgSize, scaledSvg } = await import("../mods/changes-readable/image-size.js");
  const source = '<!-- <svg width="99"> --><svg width="24" height="12" viewBox="0 0 48 24"><rect width="48" height="24" fill="red"/></svg>';
  const size = svgSize(source);
  assert.deepEqual(size, { width: 24, height: 12 });
  const scaled = scaledSvg(source, size, 500);
  assert.deepEqual(svgSize(scaled), { width: 240, height: 120 });
  assert.ok(scaled.endsWith('viewBox="0 0 48 24"><rect width="48" height="24" fill="red"/></svg>'));
  assert.deepEqual(svgSize('<svg viewBox="0 0 32 16"/>'), { width: 32, height: 16 });
  assert.deepEqual(svgSize('<svg width="1in" viewBox="0 0 32 16"/>'), { width: 96, height: 48 });
  assert.match(scaledSvg('<svg width="24" height="12"/>', size, 125), /viewBox="0 0 24 12"/);
});
