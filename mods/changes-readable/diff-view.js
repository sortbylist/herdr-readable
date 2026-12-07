import { div } from "gpui-kit";
import { Scrollbar, ScrollHandle, TextView, v_flex } from "gpui-base";

const rowHeight = size => Math.ceil(size * 1.8);
const charWidth = size => size * 0.64;
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;
const untab = text => text.replace(/[^\t]*\t/g, part => part.slice(0, -1).padEnd((part.length - 1) - (part.length - 1) % 4 + 4));
const markdownEscape = /[!-\/:-@\[-`{-~]|^ +| +$/g;
const copyBinding = Symbol.for("herdr-readable.diff-copy");
const copyAction = "herdr_readable_diff_copy";

function escapeLine(text) {
  const offsets = [], escaped = [];
  let source = "", end = 0;
  for (const match of text.matchAll(markdownEscape)) {
    const index = match.index;
    source += text.slice(end, index);
    for (let offset = 0; offset < match[0].length; offset++) {
      const char = match[0][offset];
      const encoded = char === " " ? "&#32;" : `\\${char}`;
      source += encoded;
      const position = index + offset + 1;
      offsets.push(position);
      escaped.push(source.length);
    }
    end = index + match[0].length;
  }
  return { source: source + text.slice(end), offsets, escaped };
}

function translateOffset(from, to, position) {
  let first = 0, last = from.length;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    if (from[middle] <= position) first = middle + 1;
    else last = middle;
  }
  return first === 0 ? position : position + to[first - 1] - from[first - 1];
}

export class DiffView {
  constructor(cx) {
    this.rows = [];
    this.text = "";
    this.selectedRows = new Map();
    this.vertical = ScrollHandle.new();
    if (!globalThis[copyBinding]) {
      cx.bind_keys(["ctrl-c", "cmd-c"].map(keystroke => ({ keystroke, action: copyAction, context: "ReadableDiff > TextView" })));
      globalThis[copyBinding] = true;
    }
  }

  setLines(lines) {
    this.selectedRows.clear();
    let old = 0, next = 0, start = 0, longest = 0, lastNumber = 0;
    this.rows = lines.map(line => {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      const kind = hunk ? "@" : line[0];
      let number;
      if (hunk) { old = Number(hunk[1]); next = Number(hunk[2]); }
      else if (kind === "-") number = old++;
      else if (kind === "+") number = next++;
      else if (kind === " ") { old++; number = next++; }
      const text = untab(number === undefined ? line : line.slice(1));
      const row = { kind, number, text, start, ...escapeLine(text) };
      start += text.length + 1;
      lastNumber = Math.max(lastNumber, number ?? 0);
      const columns = text.length + (text.match(wideGlyph) ?? []).filter(glyph => glyph.length === 1).length;
      longest = Math.max(longest, columns);
      return row;
    });
    this.text = this.rows.map(row => row.text).join("\n");
    this.longest = longest;
    this.gutterChars = Math.max(4, String(lastNumber).length);
  }

  copy(cx) {
    const indices = [...this.selectedRows.keys()].sort((left, right) => left - right);
    if (!indices.length) { cx.propagate(); return; }
    const first = indices[0], last = indices.at(-1);
    const selected = this.rows.slice(first, last + 1).map((row, offset) => {
      if (offset > 0 && first + offset < last) return row.text;
      const { text, range } = this.selectedRows.get(first + offset);
      if (!range) return text;
      const start = translateOffset(row.escaped, row.offsets, range.start);
      const end = translateOffset(row.escaped, row.offsets, range.end);
      const picked = row.text.slice(start, end);
      return picked.trim() === text ? picked : text;
    });
    cx.write_to_clipboard(selected.join("\n"));
  }

  reveal({ start }) {
    let first = 0, last = this.rows.length;
    while (first < last) {
      const middle = Math.floor((first + last) / 2);
      if (this.rows[middle].start <= start) first = middle + 1;
      else last = middle;
    }
    this.vertical.scroll_to_item(Math.max(0, first - 1));
  }

  renderRow(row, index, id, find, t, height, gutter, wrap) {
    const text = TextView.markdown(`${id}-text`, row.source || "&#32;")
      .w_full().min_w(0).line_height(`${height}px`).raw_html(false).selectable(true)
      .on_selection_change(selection => {
        if (this.rows[index] !== row) return;
        if (selection) this.selectedRows.set(index, selection);
        else this.selectedRows.delete(index);
      });
    for (const { start, end, active } of find.ranges(row.start, row.start + row.text.length)) {
      const from = translateOffset(row.offsets, row.escaped, start - row.start);
      const to = translateOffset(row.offsets, row.escaped, end - row.start);
      text.highlight_range(from, to, active ? t.accent + "66" : t.accent + "28");
    }
    const frame = div().w_full().min_h(height).flex_none().line_height(`${height}px`)
      .when(!wrap, el => el.h(height).whitespace_nowrap());
    if (row.kind === "@") return frame.px(12).bg(t.raised).child(text.text_color(t.dim));
    return frame.flex().items_start().gap(10).pr(12)
      .when(row.kind === "+", el => el.bg(t.ansi2 + "18"))
      .when(row.kind === "-", el => el.bg(t.ansi1 + "18"))
      .child(div().w(gutter).flex_none().text_right().text_color(t.dim).child(row.number === undefined ? "" : String(row.number)))
      .child(div().flex_1().min_w(0).child(text));
  }

  render(id, find, t, size, wrap) {
    const height = rowHeight(size);
    const gutter = Math.ceil(this.gutterChars * charWidth(size)) + 2;
    const width = Math.ceil(this.longest * charWidth(size)) + gutter + 32;
    const rows = v_flex().id(id).size_full().overflow_y_scroll().track_scroll(this.vertical)
      .when(!wrap, el => el.min_w(width))
      .children(this.rows.map((row, index) => this.renderRow(row, index, `${id}-${index}`, find, t, height, gutter, wrap)));
    return div().id(`${id}-view`).size_full().relative().key_context("ReadableDiff")
      .on_mouse_down("left", event => {
        if (!event.modifiers.shift) this.selectedRows.clear();
      })
      .on_action(copyAction, (_event, cx) => this.copy(cx))
      .child(wrap ? rows : div().id(`${id}-horizontal`).size_full().overflow_x_scrollbar().child(rows))
      .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0());
  }
}
