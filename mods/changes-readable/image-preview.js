import { div, image } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { Buffer } from "buffer";
import { createHash } from "crypto";
import { exists, mkdir, readdir, unlink, writeFile } from "fs/promises";
import { appHome, exec, settings, window } from "herdr";
import { execPS } from "./powershell.js";

const MAX_BYTES = 5 * 1024 * 1024;
const CACHE = "data/herdr-readable-image-previews";
const WINDOWS_READ = `
$ErrorActionPreference = 'Stop'
$stream = [IO.File]::OpenRead($file)
try {
    $reader = [IO.BinaryReader]::new($stream)
    [Console]::Write([Convert]::ToBase64String($reader.ReadBytes(${MAX_BYTES + 1})))
} finally { $stream.Dispose() }
`;
const UNIX_READ = 'test -f "$1" && head -c "$2" < "$1" | base64';
const quote = text => `'${text.replace(/['‘’‚‛]/g, "$&$&")}'`;

export const imagePath = path => /\.(?:png|jpe?g|webp|gif|bmp)$/i.test(path ?? "");

async function readImage(path, on) {
  const readWindows = () => execPS(["-NoProfile", "-NonInteractive", "-Command", `$file = ${quote(path)}\n${WINDOWS_READ}`], { on });
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return readWindows();
  try {
    return await exec("sh", ["-c", UNIX_READ, "image-preview", path, String(MAX_BYTES + 1)], { on });
  } catch (error) {
    if (on && String(error).includes("cannot start sh: program not found")) return readWindows();
    throw error;
  }
}

function format(bytes) {
  const header = String.fromCharCode(...bytes.subarray(0, 12));
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return "png";
  if (header.startsWith("\xff\xd8\xff")) return "jpg";
  if (header.startsWith("RIFF") && header.slice(8) === "WEBP") return "webp";
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) return "gif";
  if (header.startsWith("BM")) return "bmp";
  return null;
}

export async function loadImage(path, on, previous) {
  const result = await readImage(path, on);
  if (result.code !== 0 || !result.stdout.trim()) throw new Error("Cannot read this image");
  const base64 = result.stdout.replace(/\s/g, "");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > MAX_BYTES) throw new Error("Image exceeds the 5 MiB preview limit");
  const extension = format(bytes);
  if (!extension) throw new Error("Unrecognized image format");

  // Named by content as well as time: the same picture keeps one file, so a second viewer (the
  // panel after the popup, or another copy) reuses the decoded asset instead of decoding a new one.
  // The hash goes over the base64 text: this runtime's sha256 reads a typed array as empty, and
  // Buffer.toString returns "" whatever the encoding.
  const hash = createHash("sha256").update(base64).digest("hex");
  const home = appHome(), directory = `${home}/${CACHE}`;
  if (previous?.hash === hash && await exists(`${home}/${previous.source}`)) return previous;
  const cached = await readdir(directory).catch(() => []);
  const known = cached.find(entry => entry.endsWith(`-${hash}.${extension}`));
  if (known) return { hash, source: `${CACHE}/${known}` };
  const now = Date.now(), name = `${now}-${hash}.${extension}`;
  await mkdir(directory, { recursive: true });
  await writeFile(`${directory}/${name}`, bytes);
  const old = cached.filter(entry => entry !== name && /^\d+-[a-z0-9]+\.(png|jpg|webp|gif|bmp)$/.test(entry)).sort().reverse();
  await Promise.allSettled(old.filter((entry, index) => index >= 63 || now - Number(entry.split("-")[0]) > 86400000)
    .map(entry => unlink(`${directory}/${entry}`)));
  return { hash, source: `${CACHE}/${name}` };
}

// A markdown copy's loaded images, taken across to a popup: the popup already has every picture
// decoded, so opening (or moving a file to the panel) costs no reads. Only the finished ones.
export const imageCache = cache => Object.fromEntries([...cache]
  .filter(([, image]) => image?.source).map(([path, { source }]) => [path, source]));

const LEVELS = [25, 33, 50, 67, 80, 100, 125, 150, 200, 250, 300, 400, 600, 800];
const FIT = LEVELS.indexOf(100);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function zoomButton(id, label, text, width, disabled, t, onClick) {
  return Button.new(id).w(width).h(24).flex_none().flex().items_center().justify_center().rounded(5)
    .text_size(12).text_color(disabled ? t.dim : t.foreground).disabled(disabled)
    .when(!disabled, el => el.cursor_pointer().hover(style => style.bg(t.hover)).focus(style => style.bg(t.selected)))
    .accessibility_label(label).tooltip(label).on_click(onClick).child(text);
}

export class ImageViewport {
  constructor() { this.reset(); }

  reset() {
    this.level = FIT;
    this.x = this.y = this.wheel = this.lastWheel = 0;
    this.drag = null;
  }

  pan(x, y) {
    const limit = Math.max(0, (LEVELS[this.level] / 100 - 1) / 2);
    this.x = clamp(x, -limit, limit);
    this.y = clamp(y, -limit, limit);
  }

  zoom(level, cx, anchorX = 0, anchorY = 0) {
    const next = clamp(level, 0, LEVELS.length - 1);
    if (next === this.level) return;
    const ratio = LEVELS[next] / LEVELS[this.level];
    this.level = next;
    this.drag = null;
    this.pan(anchorX + (this.x - anchorX) * ratio, anchorY + (this.y - anchorY) * ratio);
    cx.notify();
  }

  scroll(event, cx) {
    const delta = event.delta_lines?.y ?? event.delta.y;
    if (!delta) return;
    cx.stop_propagation();
    let steps = Math.sign(delta);
    if (!event.delta_lines) {
      const now = Date.now();
      if (now - this.lastWheel > 250 || this.wheel * delta < 0 || event.touch_phase === "started") this.wheel = 0;
      this.lastWheel = now;
      this.wheel += delta;
      steps = Math.trunc(this.wheel / 36);
      this.wheel -= steps * 36;
    }
    if (!steps) return;
    const point = event.local_position, bounds = event.bounds;
    const x = point && bounds?.width ? point.x / bounds.width - 0.5 : 0;
    const y = point && bounds?.height ? point.y / bounds.height - 0.5 : 0;
    this.zoom(this.level + steps, cx, x, y);
  }

  render(source, t, onOpen) {
    const zoom = LEVELS[this.level];
    const picture = image(source).id("image-preview").absolute()
      .left(`${50 - zoom / 2 + this.x * 100}%`).top(`${50 - zoom / 2 + this.y * 100}%`)
      .w(`${zoom}%`).h(`${zoom}%`);
    return v_flex().size_full().min_h(0)
      .child(h_flex().flex_none().h(29).px(8).gap(2).items_center().justify_end().border_b(1).border_color(t.border)
        .child(zoomButton("image-zoom-out", "Zoom out", "−", 26, this.level === 0, t, (_e, cx) => this.zoom(this.level - 1, cx)))
        .child(zoomButton("image-zoom-fit", "Fit image", `${zoom}%`, 48, this.level === FIT, t, (_e, cx) => this.zoom(FIT, cx)))
        .child(zoomButton("image-zoom-in", "Zoom in", "+", 26, this.level === LEVELS.length - 1, t, (_e, cx) => this.zoom(this.level + 1, cx))))
      .child(div().id("image-viewport").flex_1().min_h(0).relative().overflow_hidden()
        .on_scroll_wheel((event, cx) => this.scroll(event, cx))
        .when(zoom > 100, el => el.cursor_grab().on_mouse_down("left", (event, cx) => {
          const { position, bounds } = event;
          if (!bounds?.width || !bounds.height) return;
          this.drag = { position, bounds, x: this.x, y: this.y };
          cx.stop_propagation();
          cx.notify();
        }))
        .when(Boolean(this.drag), el => el.cursor_grabbing()
          .on_window_mouse_move((event, cx) => {
            const drag = this.drag;
            if (!drag) return;
            if (event.pressed_button === "left") {
              this.pan(drag.x + (event.position.x - drag.position.x) / drag.bounds.width,
                drag.y + (event.position.y - drag.position.y) / drag.bounds.height);
            } else this.drag = null;
            cx.notify();
          })
          .on_window_mouse_up("left", (_event, cx) => { this.drag = null; cx.notify(); }))
        .child(this.drag || !onOpen ? picture : picture.cursor_pointer()
          .accessibility_label("Open the full image").on_click(() => onOpen(source))));
  }
}
