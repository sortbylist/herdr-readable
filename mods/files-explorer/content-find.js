import { div } from "gpui-kit";
import { h_flex, Input, InputState } from "gpui-base";

const bindings = Symbol.for("herdr-readable.content-find-bindings.v2");
const context = "ReadableContentFind";
const openContext = "ReadableContentFindOpen";
const findAction = "herdr_readable_content_find";
const closeAction = "herdr_readable_content_find_close";

export class ContentFind {
  constructor(focus, cx) {
    if (!globalThis[bindings]) {
      cx.bind_keys([
        ...[context, openContext].flatMap(scope => ["ctrl-f", "cmd-f"].flatMap(keystroke =>
          [scope, `${scope} > Input`].map(context => ({ keystroke, action: findAction, context })))),
        { keystroke: "escape", action: closeAction, context: openContext },
      ]);
      globalThis[bindings] = true;
    }
    this.focus = focus;
    this.open = false;
    this.query = "";
    this.matches = [];
    this.index = -1;
    this.input = InputState.new({ placeholder: "Find in file" });
    this.input.on("change", (_event, cx) => {
      this.query = this.input.value();
      this.update();
      cx.notify();
    });
    this.input.on("submit", (event, cx) => this.move(event.shift ? -1 : 1, cx));
  }

  setTarget(text, target = null) {
    if (this.text === text && this.target === target) return;
    this.text = text;
    this.target = target;
    this.selection = null;
    if (this.open) this.update();
  }

  setEditor(editor, text) {
    this.setTarget(text, editor && {
      select: range => editor.set_selected_range(range),
      clear: range => {
        const { start, end } = editor.selected_range();
        if (start === range.start && end === range.end) editor.set_selected_range({ start, end: start });
      },
      focus: () => editor.focus(),
    });
  }

  show(cx) {
    if (!this.open) {
      this.open = true;
      this.update();
    }
    this.input.set_selected_range({ start: 0, end: this.query.length });
    this.input.focus();
    cx.notify();
  }

  toggle(cx) {
    if (this.open) this.close(cx);
    else this.show(cx);
  }

  hide() {
    if (!this.open) return;
    this.open = false;
    this.input.blur();
  }

  close(cx) {
    if (this.selection) this.target?.clear?.(this.selection);
    this.selection = null;
    this.hide();
    if (this.target?.focus) this.target.focus();
    else this.focus.focus();
    cx.notify();
  }

  bind(element, show) {
    return element.when(this.text !== undefined || this.open, el => el
      .key_context(this.open ? openContext : context)
      .on_action(findAction, (_event, cx) => {
        if (this.text === undefined) { cx.propagate(); return; }
        show(cx);
      })
      .on_action(closeAction, (_event, cx) => this.close(cx)));
  }

  update() {
    this.matches = [];
    this.index = -1;
    if (this.text === undefined) return;
    if (this.query && this.query.length <= this.text.length) {
      const literal = this.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(literal, "giu");
      for (const match of this.text.matchAll(pattern)) this.matches.push(match.index);
    }
    if (this.matches.length) {
      this.index = 0;
      this.select();
    } else if (this.selection) {
      this.target?.clear?.(this.selection);
      this.selection = null;
    }
  }

  select() {
    const start = this.matches[this.index];
    this.selection = { start, end: start + this.query.length };
    this.target?.select?.(this.selection);
  }

  move(direction, cx) {
    const total = this.matches.length;
    if (!total) return;
    this.index = (this.index + direction + total) % total;
    this.select();
    cx.notify();
  }

  ranges(start, end, limit = Infinity) {
    if (!this.open || !this.matches.length) return [];
    let first = 0, last = this.matches.length;
    while (first < last) {
      const middle = Math.floor((first + last) / 2);
      if (this.matches[middle] + this.query.length <= start) first = middle + 1;
      else last = middle;
    }
    const ranges = [];
    for (let index = first; index < this.matches.length && this.matches[index] < end; index++) {
      if (index - first >= limit && index !== this.index) {
        if (index > this.index) break;
        index = this.index;
        if (this.matches[index] >= end) break;
      }
      const offset = this.matches[index];
      ranges.push({ start: Math.max(start, offset), end: Math.min(end, offset + this.query.length), active: index === this.index });
    }
    return ranges;
  }

  highlight(view, text, t) {
    for (const { start, end, active } of this.ranges(0, text.length, 1000)) {
      view.highlight_range(start, end, active ? t.blocked + "85" : t.blocked + "40");
    }
    return view;
  }

  render(id, t) {
    const total = this.matches.length;
    const button = (name, glyph, label, enabled, click) => div().id(`${id}-${name}`).size(23).flex_none()
      .flex().items_center().justify_center().rounded(4).text_color(enabled ? t.foreground : t.dim)
      .accessibility_label(label).tooltip(label)
      .when(enabled, el => el.cursor_pointer().hover(style => style.bg(t.hover)).on_click(click)).child(glyph);
    return h_flex().id(id).flex_none().h(34).px(8).gap(3).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).h(25).px(6).rounded(5).border_1().border_color(t.input)
        .child(Input.new(this.input).size_full().text_size(12).text_color(t.foreground)))
      .child(div().flex_none().px(3).text_size(11).text_color(t.muted)
        .child(!this.query ? "" : total ? `${this.index + 1}/${total}` : "No matches"))
      .child(button("prev", "↑", "Previous match (Shift+Enter)", total > 0, (_event, cx) => this.move(-1, cx)))
      .child(button("next", "↓", "Next match (Enter)", total > 0, (_event, cx) => this.move(1, cx)))
      .child(button("close", "×", "Close find (Esc)", true, (_event, cx) => this.close(cx)));
  }
}
