// Draws markdown segments from markdown-images.js: TextView for text, image() for
// images, each clickable when the caller passes `onImage` (the preview popup's own layer).
import { div } from "gpui-kit";
import { TextView, v_flex } from "gpui-base";
import { loadImage, previewPicture } from "./image-preview.js";
import { fitPercent } from "./image-size.js";

// Block images get a bounded box: laid out at their natural height, a big screenshot
// leaves a huge empty block in the flow.
const IMAGE_HEIGHT = 280;

// Starts each block image loading once; `cache` keeps results across renders (path → image).
export function loadImages(parts, cache, on, cx) {
  for (const part of parts) {
    if (part.kind !== "image") continue;
    const cached = cache.get(part.path);
    if (cached) { part.image = cached; continue; }
    cache.set(part.path, part.image = { loading: true });
    cx.spawn(async cx => {
      try { part.image = await loadImage(part.path, on); }
      catch (error) { part.image = { error: String(error.message ?? error) }; }
      cache.set(part.path, part.image);
      cx.notify();
    });
  }
}

export function markdownBody(parts, t, { id, find, onSelection, onImage, imageHeight = IMAGE_HEIGHT } = {}) {
  return v_flex().w_full().gap(10).children(parts.map(part => {
    if (part.kind === "text") {
      const view = TextView.markdown(`${id}-${part.offset}`, part.text).w_full().flex_none().raw_html(false).selectable(true);
      if (onSelection) view.on_selection_change(onSelection);
      for (const { start, end, active } of find?.ranges(part.offset, part.offset + part.text.length, 1000) ?? []) {
        view.highlight_range(start - part.offset, end - part.offset, active ? t.blocked + "85" : t.blocked + "40");
      }
      return view;
    }
    const loaded = part.image?.source;
    const size = part.image?.size;
    const scale = size ? fitPercent(size, { width: part.imageWidth ?? size.width, height: imageHeight }) / 100 : 1;
    const box = div().id(`${id}-image-${part.offset}`).w_full().min_h(0).flex_none().rounded(6).overflow_hidden()
      .when(loaded && Boolean(onImage), el => el.cursor_pointer().hover(style => style.bg(t.hover))
        .accessibility_label(`View ${part.alt || part.path} full size`)
        .on_click((_e, cx) => onImage({ ...part.image, path: part.path }, part.alt || part.path, cx)));
    return box.child(loaded
      ? div().w_full().h(imageHeight).flex().items_center().justify_center()
        .when(Boolean(part.image.padding), el => el.id(`${id}-image-box-${part.offset}`).on_size_change(({ width }, cx) => {
          if (width > 0 && part.imageWidth !== width) {
            part.imageWidth = width;
            cx.notify();
          }
        }))
        .child(previewPicture(part.image).w(size.width * scale).h(size.height * scale)
          .max_w_full().max_h_full().accessibility_label(part.alt))
      : div().p(10).text_size(12).text_color(t.dim).child(part.image?.error ?? (part.alt || part.path)));
  }));
}
