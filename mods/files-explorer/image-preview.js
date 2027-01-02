import { div, image, svg } from "gpui-kit";
import { Button, h_flex } from "gpui-base";
import { Buffer } from "buffer";
import { createHash } from "crypto";
import { exists, mkdir, readFile, readdir, unlink, writeFile } from "fs/promises";
import { appHome, exec, settings, window } from "herdr";
import { execPS } from "./powershell.js";
import { bitmapSize, fitPercent, paddedWebp, percentLabel, scaledSvg, svgSize, WEBP_PADDING } from "./image-size.js";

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

export const imagePath = path => /\.(?:png|jpe?g|webp|gif|bmp|svg)$/i.test(path ?? "");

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
  const extension = /\.svg$/i.test(path) ? "svg" : format(bytes);
  if (!extension) throw new Error("Unrecognized image format");

  // Named by content as well as time: the same picture keeps one file, so a second viewer (the
  // panel after the popup, or another copy) reuses the decoded asset instead of decoding a new one.
  // The hash goes over the base64 text: this runtime's sha256 reads a typed array as empty, and
  // Buffer.toString returns "" whatever the encoding.
  const hash = createHash("sha256").update(base64).digest("hex");
  const home = appHome();
  if (previous?.hash === hash && await exists(`${home}/${previous.source}`)) return previous;
  const vector = extension === "svg";
  const bitmap = vector ? null : bitmapSize(bytes, extension);
  const padded = bitmap && extension === "webp" && paddedWebp(bytes, bitmap);
  const source = await cacheImage(padded ? createHash("sha256").update("padded:" + hash).digest("hex") : hash, extension, padded || bytes);
  const size = vector ? svgSize(await readFile(`${home}/${source}`, "utf8")) : bitmap;
  if (!(size?.width > 0 && size.height > 0)) throw new Error("Cannot determine image dimensions");
  return { hash, source, size, vector, padding: padded ? WEBP_PADDING : 0 };
}

async function cacheImage(hash, extension, bytes, original) {
  const directory = `${appHome()}/${CACHE}`;
  const cached = await readdir(directory).catch(() => []);
  const now = Date.now();
  const expired = entry => now - Number(entry.split("-")[0]) > 86400000;
  const known = cached.find(entry => entry.endsWith(`-${hash}.${extension}`) && !expired(entry));
  if (known) return `${CACHE}/${known}`;
  const name = `${now}-${hash}.${extension}`;
  await mkdir(directory, { recursive: true });
  await writeFile(`${directory}/${name}`, bytes);
  const old = cached.filter(entry => entry !== name && /^\d+-[a-z0-9]+\.(png|jpg|webp|gif|bmp|svg)$/.test(entry)).sort().reverse();
  await Promise.allSettled(old.filter((entry, index) => `${CACHE}/${entry}` !== original && (index >= 63 || expired(entry)))
    .map(entry => unlink(`${directory}/${entry}`)));
  return `${CACHE}/${name}`;
}

// A markdown copy's loaded images, taken across to a popup: the popup already has every picture
// decoded, so opening (or moving a file to the panel) costs no reads. Only the finished ones.
export const imageCache = cache => Object.fromEntries([...cache]
  .filter(([, image]) => image?.source));

const LEVELS = [25, 33, 50, 67, 80, 100, 125, 150, 200, 250, 300, 400, 500, 600, 800];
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
    this.percent = null;
    this.x = this.y = this.wheel = this.lastWheel = 0;
    this.drag = null;
    this.asset = this.variant = this.pending = null;
    this.bounds = null;
  }

  get zoomPercent() {
    return this.percent ?? fitPercent(this.asset?.size, this.bounds);
  }

  dimensions() {
    const scale = this.zoomPercent / 100;
    const size = this.asset?.size;
    if (!size || !this.bounds?.width || !this.bounds.height) return { width: scale, height: scale };
    return { width: size.width * scale / this.bounds.width, height: size.height * scale / this.bounds.height };
  }

  resizeSvg(cx) {
    const asset = this.asset, zoom = Math.ceil(this.zoomPercent);
    if (!asset?.vector || this.pending?.asset === asset && this.pending.zoom === zoom) return;
    const request = this.pending = { asset, zoom };
    cx.spawn(async cx => {
      try {
        const text = await readFile(`${appHome()}/${asset.source}`, "utf8");
        const hash = createHash("sha256").update(`svg:${asset.hash}:${zoom}`).digest("hex");
        const source = await cacheImage(hash, "svg", scaledSvg(text, asset.size, zoom), asset.source);
        if (this.pending === request) this.variant = source;
      } catch {
        if (this.pending === request) this.variant = null;
      }
      if (this.pending === request) cx.notify();
    });
  }

  pan(x, y) {
    const { width, height } = this.dimensions();
    const limitX = Math.max(0, (width - 1) / 2), limitY = Math.max(0, (height - 1) / 2);
    this.x = clamp(x, -limitX, limitX);
    this.y = clamp(y, -limitY, limitY);
  }

  zoom(steps, cx, anchorX = 0, anchorY = 0) {
    const previous = this.zoomPercent;
    let next = previous;
    const levels = steps > 0 ? LEVELS : [...LEVELS].reverse();
    for (let count = 0; count < Math.abs(steps); count++) {
      const target = levels.find(level => steps > 0 ? level > next : level < next);
      if (!target) break;
      next = target;
    }
    if (steps && next === previous) return;
    this.percent = steps ? next : null;
    const ratio = this.zoomPercent / previous;
    this.drag = null;
    this.resizeSvg(cx);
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
    this.zoom(steps, cx, x, y);
  }

  controls(t) {
    return h_flex().flex_none().items_center().gap(2)
      .child(zoomButton("image-zoom-out", "Zoom out", svg("mods/changes-readable/zoom-out.svg").size(15),
        24, this.zoomPercent <= LEVELS[0], t, (_e, cx) => this.zoom(-1, cx)))
      .child(zoomButton("image-zoom-in", "Zoom in", svg("mods/changes-readable/zoom-in.svg").size(15),
        24, this.zoomPercent >= LEVELS.at(-1), t, (_e, cx) => this.zoom(1, cx)));
  }

  render(asset, t, onOpen) {
    if (this.asset?.source !== asset.source) {
      this.reset();
      this.asset = asset;
    }
    const zoom = this.zoomPercent;
    const { width, height } = this.dimensions();
    const picture = previewPicture(asset, this.variant ?? asset.source).id("image-preview").absolute()
      .left(`${50 - width * 50 + this.x * 100}%`).top(`${50 - height * 50 + this.y * 100}%`)
      .w(`${width * 100}%`).h(`${height * 100}%`);
    return div().id(`image-viewport-${asset.hash}`).size_full().min_h(0).relative().overflow_hidden()
        .on_size_change((bounds, cx) => {
          if (this.asset !== asset || !bounds.width || !bounds.height) return;
          this.bounds = bounds;
          this.pan(this.x, this.y);
          this.resizeSvg(cx);
          cx.notify();
        })
        .on_scroll_wheel((event, cx) => this.scroll(event, cx))
        .when(width > 1 || height > 1, el => el.cursor_grab().on_mouse_down("left", (event, cx) => {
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
          .accessibility_label("Open the full image").on_click(() => onOpen(asset.source)))
        .child(zoomButton("image-zoom-fit", "Fit image (up to 100%)", percentLabel(zoom), 62, this.percent === null, t, (_e, cx) => this.zoom(0, cx))
          .absolute().top(8).right(8).bg(t.surface + "e6").text_color(t.foreground)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()));
  }
}

export function previewPicture(asset, source = asset.source) {
  const picture = image(source);
  if (!asset.padding) return picture;
  const insetX = 100 * asset.padding / asset.size.width;
  const insetY = 100 * asset.padding / asset.size.height;
  return div().relative().overflow_hidden().child(picture.absolute()
    .left(`-${insetX}%`).top(`-${insetY}%`).w(`${100 + 2 * insetX}%`).h(`${100 + 2 * insetY}%`));
}
