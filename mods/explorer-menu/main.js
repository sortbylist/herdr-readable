import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { closeOverlay, props, theme } from "herdr";
import { openInExplorer } from "./actions.js";

const labels = {
  folder: "Open in Explorer",
  file: "Show in Explorer",
  parent: "Open Containing Folder",
};

export default class ExplorerMenu extends View {
  init(_props, cx) {
    this.focus = cx.focus_handle();
    this.focus.focus();
  }

  render() {
    const t = theme(), { overlay, mode, path, name, explorer } = props() ?? {};
    const choose = async () => {
      if (this.opening) return;
      this.opening = true;
      await openInExplorer(path, mode);
      closeOverlay(overlay);
    };
    const copy = (text, cx) => {
      cx.write_to_clipboard(text);
      closeOverlay(overlay);
    };
    const item = (id, label, icon, run) => h_flex().id(id).h(31).px(8).gap(9).items_center().rounded(7)
      .text_size(12.8).text_color(t.foreground).hover(style => style.bg(t.hover)).cursor_pointer()
      .on_click((_event, cx) => run(cx))
      .child(svg(`mods/${icon}.svg`).size(14).flex_none().text_color(t.muted))
      .child(label);
    return div().id("explorer-menu").track_focus(this.focus).w_full().p(5).bg(t.popover)
      .on_key_down((event, cx) => {
        if (event.key !== "enter") return;
        cx.stop_propagation();
        if (explorer) cx.spawn(choose);
        else copy(path, cx);
      })
      .when(explorer && Boolean(labels[mode]), menu => menu.child(
        item("open-in-explorer", labels[mode], "workspace-chrome/folder", cx => cx.spawn(choose))))
      .child(item("copy-name", "Copy Name", "explorer-menu/copy", cx => copy(name, cx)))
      .child(item("copy-full-path", "Copy Full Path", "explorer-menu/copy", cx => copy(path, cx)));
  }
}
