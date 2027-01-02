export function bitmapSize(bytes, format) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pair = (offset, littleEndian) => ({
    width: view.getUint16(offset, littleEndian), height: view.getUint16(offset + 2, littleEndian),
  });
  if (format === "png" && bytes.length >= 24) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (format === "gif" && bytes.length >= 10) return pair(6, true);
  if (format === "bmp" && bytes.length >= 22) {
    if (view.getUint32(14, true) === 12) return pair(18, true);
    if (bytes.length >= 26) return { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)) };
  }
  if (format === "jpg") {
    let offset = 2;
    while (offset + 4 <= bytes.length && bytes[offset] === 255) {
      const marker = bytes[offset + 1];
      if (marker === 255) { offset++; continue; }
      if (marker === 218 || marker === 217) break;
      const length = view.getUint16(offset + 2);
      if (length < 2 || offset + 2 + length > bytes.length) break;
      if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker) && length >= 7) {
        return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
      }
      offset += 2 + length;
    }
  }
  if (format === "webp" && bytes.length >= 25) {
    const type = String.fromCharCode(...bytes.subarray(12, 16));
    if (type === "VP8L") {
      const bits = view.getUint32(21, true);
      return { width: (bits & 16383) + 1, height: ((bits >>> 14) & 16383) + 1 };
    }
    if (bytes.length >= 30 && type === "VP8X") {
      const dimension = offset => 1 + view.getUint16(offset, true) + bytes[offset + 2] * 65536;
      return { width: dimension(24), height: dimension(27) };
    }
    if (bytes.length >= 30 && type === "VP8 ") {
      const { width, height } = pair(26, true);
      return { width: width & 16383, height: height & 16383 };
    }
  }
  return null;
}

export const WEBP_PADDING = 2;

export function paddedWebp(bytes, { width, height }) {
  const canvasWidth = width + 2 * WEBP_PADDING, canvasHeight = height + 2 * WEBP_PADDING;
  if (!width || !height || canvasWidth > 16384 || canvasHeight > 16384 || canvasWidth * canvasHeight > 16000000) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  let profile, frameSize = 0, hasImage = false;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const type = String.fromCharCode(...bytes.subarray(offset, offset + 4));
    const length = view.getUint32(offset + 4, true);
    const end = offset + 8 + length + length % 2;
    if (end > bytes.length || type === "ANIM" || type === "ANMF") return null;
    if (type === "VP8X" && (bytes[offset + 8] & 2)) return null;
    const chunk = bytes.subarray(offset, end);
    if (type === "ICCP") profile = chunk;
    if (type === "VP8 " || type === "VP8L") {
      if (hasImage || !length) return null;
      hasImage = true;
    }
    if (type === "ALPH" || type === "VP8 " || type === "VP8L") {
      chunks.push(chunk);
      frameSize += chunk.length;
    }
    offset = end;
  }
  if (!hasImage) return null;
  const canvasHeader = 30, animationHeader = 14, frameHeader = 24;
  const output = new Uint8Array(canvasHeader + (profile?.length ?? 0) + animationHeader + frameHeader + frameSize);
  const header = new DataView(output.buffer);
  const tag = (offset, text) => output.set([...text].map(char => char.charCodeAt(0)), offset);
  const write = (offset, value) => header.setUint32(offset, value, true);
  const write24 = (offset, value) => {
    header.setUint16(offset, value, true);
    output[offset + 2] = value >> 16;
  };
  tag(0, "RIFF");
  write(4, output.length - 8);
  tag(8, "WEBPVP8X");
  write(16, 10);
  output[20] = 0x12 | (profile ? 0x20 : 0);
  write24(24, canvasWidth - 1);
  write24(27, canvasHeight - 1);
  let offset = canvasHeader;
  if (profile) { output.set(profile, offset); offset += profile.length; }
  tag(offset, "ANIM");
  write(offset + 4, 6);
  output[offset + 12] = 1;
  offset += animationHeader;
  tag(offset, "ANMF");
  write(offset + 4, frameSize + 16);
  output[offset + 8] = output[offset + 11] = WEBP_PADDING / 2;
  write24(offset + 14, width - 1);
  write24(offset + 17, height - 1);
  write24(offset + 20, 1000);
  output[offset + 23] = 2;
  offset += frameHeader;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length; }
  return output;
}

export function fitPercent(size, bounds) {
  if (!bounds?.width || !bounds.height) return 100;
  return 100 * Math.min(1, bounds.width / size.width, bounds.height / size.height);
}

export function percentLabel(percent) {
  if (percent < 0.1) return "<0.1%";
  return Math.round(percent * 10) / 10 + "%";
}

const svgRoot = /<!--[\s\S]*?-->|<svg\b(?:[^"'>]|"[^"]*"|'[^']*')*>/gi;
const rootTag = text => text.match(svgRoot)?.find(tag => !tag.startsWith("<!--"));
const svgLength = (root, name) => {
  const value = root.match(new RegExp("\\s" + name + "\\s*=\\s*([\"'])(.*?)\\1", "i"))?.[2].trim();
  const match = value?.match(/^(\d*\.?\d+(?:e[+-]?\d+)?)\s*(px|in|cm|mm|pt|pc|q)?$/i);
  if (!match) return 0;
  const units = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 96 / 72, pc: 16, q: 96 / 101.6 };
  const pixels = Number(match[1]) * units[match[2]?.toLowerCase() ?? "px"];
  return Number.isFinite(pixels) ? pixels : 0;
};

export function svgSize(text) {
  const root = rootTag(text);
  if (!root) return null;
  const box = root.match(/\sviewBox\s*=\s*["']([^"']+)["']/i)?.[1].trim().split(/[\s,]+/).map(Number);
  const ratio = box?.length === 4 && box[2] > 0 && box[3] > 0 ? box[2] / box[3] : 0;
  const width = svgLength(root, "width"), height = svgLength(root, "height");
  if (ratio && Number.isFinite(ratio)) {
    if (width && !height) return { width, height: width / ratio };
    if (height && !width) return { width: height * ratio, height };
    if (!width && !height) return { width: box[2], height: box[3] };
  }
  return { width: width || 300, height: height || 150 };
}

export function scaledSvg(text, size, zoom) {
  const scale = Math.min(zoom / 50, 4096 / Math.max(size.width, size.height));
  const width = Math.max(1, Math.round(size.width * scale)), height = Math.max(1, Math.round(size.height * scale));
  const root = rootTag(text);
  if (!root) return text;
  return text.replace(root, () => {
    const attributes = root.slice(4).replace(/\s(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
    const box = /\sviewBox\s*=/i.test(root) ? "" : ' viewBox="0 0 ' + size.width + ' ' + size.height + '"';
    return '<svg width="' + width + '" height="' + height + '"' + box + attributes;
  });
}
