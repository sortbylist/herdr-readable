// Splits Markdown at block-level local images: TextView only loads absolute HTTP(S)
// images, so images relative to the file or absolute paths are drawn by the preview.
const imageLine = /^!\[([^\]]*)\]\(\s*<?([^\s)>]+)>?(?:\s+["'][^"']*["'])?\s*\)\s*$/;
const linkedImageLine = /^\[!\[([^\]]*)\]\(\s*<?([^\s)>]+)>?(?:\s+["'][^"']*["'])?\s*\)\]\([^)]*\)\s*$/;
const fenceLine = /^(`{3,}|~{3,})/;

// A local image source as a path: absolute as written, relative against `dir` (the
// Markdown file's folder). HTTP(S), data and other schemes return null, for TextView.
export function resolveImage(dir, src) {
  if (/^[a-z][a-z0-9+.-]+:/i.test(src)) return null;
  let path = src.replace(/[?#].*$/, "");
  try { path = decodeURIComponent(path); } catch { /* keep the raw path */ }
  if (!path) return null;
  return /^(?:[\\/]|[a-z]:[\\/])/i.test(path) ? path : `${dir}/${path}`;
}

function imageOf(line) {
  const match = imageLine.exec(line) ?? linkedImageLine.exec(line);
  return match && { alt: match[1], src: match[2] };
}

// { kind: "text", text, offset } and { kind: "image", alt, src, path, offset }; offsets index the source.
export function segments(markdown, dir = "") {
  const out = [];
  let fence = null, text = [], start = 0, offset = 0;
  const flush = () => {
    if (!text.length) return;
    out.push({ kind: "text", text: text.join("\n"), offset: start });
    text = [];
  };
  for (const line of markdown.split("\n")) {
    const marker = fenceLine.exec(line.trim());
    let found = null;
    if (marker) fence = fence === marker[1][0] ? null : fence ?? marker[1][0];
    else if (!fence) found = imageOf(line.trim());
    const path = found && resolveImage(dir, found.src);
    if (path) {
      flush();
      out.push({ kind: "image", alt: found.alt, src: found.src, path, offset });
    } else {
      if (!text.length) start = offset;
      text.push(line);
    }
    offset += line.length + 1;
  }
  flush();
  return out;
}

export function previewBlocks(parts) {
  const blocks = [];
  for (const part of parts) {
    if (part.kind === "image" || /^[ \t]*\[[^\]\n]+\]:/m.test(part.text)) {
      blocks.push(part);
      continue;
    }
    let start = 0, offset = 0, fence = null, gap = false, hasText = false;
    const flush = () => {
      blocks.push({ kind: "text", offset: part.offset + start, text: part.text.slice(start, offset) });
      start = offset;
    };
    for (const line of part.text.split("\n")) {
      const trimmed = line.trim();
      if (!fence && trimmed && hasText && (/^#{1,6}(?:\s|$)/.test(line) ||
        (gap && !/^(?:\s|[-+*>]\s|\d+[.)]\s)/.test(line)))) flush();
      const marker = fenceLine.exec(trimmed)?.[1];
      if (marker && !fence) fence = marker;
      else if (fence && marker === trimmed && marker.startsWith(fence)) fence = null;
      hasText ||= Boolean(trimmed);
      gap = !trimmed;
      offset += line.length + 1;
    }
    flush();
  }
  return blocks;
}

export function markdownFindTarget(markdown, scroll) {
  return { select: ({ start }) => {
    const blocks = markdown.blocks ??= previewBlocks(markdown.parts);
    const next = blocks.findIndex(block => block.offset > start);
    if (blocks.length) scroll.scroll_to_item(next < 0 ? blocks.length - 1 : Math.max(0, next - 1));
  } };
}

export const dirname = path => path.replace(/[\\/][^\\/]*$/, "");
