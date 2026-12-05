import { View, div } from "gpui-kit";
import { focused, run, settings, terminals, window } from "herdr";

const selectionKey = selection => selection
  ? `${selection.start.row},${selection.start.col}:${selection.end.row},${selection.end.col}` : "";

export default class TerminalCopyRelease extends View {
  start(event, cx) {
    this.gesture = undefined;
    if (event.button !== "left" || settings().copy_on_select === false) return;
    this.gesture = {
      selections: new Map(terminals().filter(term => term.selection)
        .map(term => [term.address, selectionKey(term.selection)])),
      clipboard: cx.read_from_clipboard(),
    };
  }

  move(event, cx) {
    const gesture = this.gesture;
    if (!gesture) return;
    if (event.pressed_button === "left") {
      const term = focused();
      const key = selectionKey(term?.selection);
      if (key && key !== gesture.selections.get(term.terminal)) gesture.dragged = term.terminal;
    } else if (gesture.dragged) {
      this.release(cx);
    } else {
      this.gesture = undefined;
    }
  }

  release(cx) {
    const gesture = this.gesture;
    this.gesture = undefined;
    if (!gesture) return;
    const terminal = focused()?.terminal;
    cx.timer.after(24, cx => {
      if (this.gesture || window()?.active === false || settings().copy_on_select === false) return;
      const term = focused();
      const key = selectionKey(term?.selection);
      if (!terminal || term?.terminal !== terminal || !key) return;
      if (key === gesture.selections.get(terminal) && gesture.dragged !== terminal) return;
      if (cx.read_from_clipboard() === gesture.clipboard) run("terminal.copy");
    });
  }

  render() {
    return div().id("terminal-copy-release").size_full()
      .on_mouse_down_out((event, cx) => this.start(event, cx))
      .on_window_mouse_move((event, cx) => this.move(event, cx))
      .on_window_mouse_up("left", (_event, cx) => this.release(cx));
  }
}
