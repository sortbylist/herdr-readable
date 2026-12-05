import { div } from "gpui-kit";
import { Popup } from "gpui-base";

export function withInputPaste(id, owner, input, field, colors, anchor) {
  const close = cx => {
    owner.pasteOpen = false;
    cx.notify();
  };
  return Popup.new(id, field.on_mouse_down("right", (_event, cx) => {
    cx.stop_propagation();
    input.focus();
    owner.pasteOpen = true;
    cx.notify();
  })).w_full().anchor(anchor)
    .when(owner.pasteOpen, el => el.content(div().id(`${id}-menu`).w(140).p(5).rounded(8)
      .border_1().border_color(colors.border).bg(colors.popover).shadow_md()
      .on_mouse_down_out((_event, cx) => close(cx))
      .child(div().id(`${id}-paste`).rounded(6).px(9).py(6).text_size(13).text_color(colors.foreground)
        .cursor_pointer().hover(el => el.bg(colors.hover)).on_click((_event, cx) => {
          const text = cx.read_from_clipboard();
          if (text) input.replace(text.replace(/\r\n?|\n/g, " "));
          input.focus();
          close(cx);
        }).child("Paste"))));
}
