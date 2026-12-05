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
    const t = theme(), { overlay, mode, path } = props() ?? {};
    const choose = async () => {
      if (this.opening) return;
      this.opening = true;
      await openInExplorer(path, mode);
      closeOverlay(overlay);
    };
    return div().id("explorer-menu").track_focus(this.focus).w_full().p(5).bg(t.popover)
      .on_key_down((event, cx) => {
        if (event.key !== "enter" || !labels[mode]) return;
        cx.stop_propagation();
        cx.spawn(choose);
      })
      .when(Boolean(labels[mode]), menu => menu.child(
        h_flex().id("open-in-explorer").h(31).px(8).gap(9).items_center().rounded(7).text_size(12.8)
          .text_color(t.foreground).hover(style => style.bg(t.hover)).cursor_pointer()
          .on_click((_event, cx) => { cx.spawn(choose); })
          .child(svg("mods/workspace-chrome/folder.svg").size(14).flex_none().text_color(t.muted))
          .child(labels[mode])
      ));
  }
}
