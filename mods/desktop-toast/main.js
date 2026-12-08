import { join } from "path";
import { View, div, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, exec, props, run, theme, window } from "herdr";

const WAIT_MS = 120_000;
const DOT = { error: "blocked", warning: "working", success: "done", info: "accent" };

function toUtf8Hex(value) {
  return encodeURIComponent(value).replace(/%([0-9A-F]{2})|([^%])/g,
    (_, byte, ascii) => byte ?? ascii.charCodeAt(0).toString(16).padStart(2, "0"));
}

function loginMachine(body) {
  const match = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login ([a-z0-9][a-z0-9_.-]{0,31})$/.exec(body);
  return match && match[1] === match[2] ? match[1] : null;
}

export default class DesktopToast extends View {
  init(initialProps, cx) {
    if (checking()) return;
    const p = initialProps?.title !== undefined ? initialProps : props();
    if (!p?.title || !p.overlay) return;

    const { title, action } = p;
    const body = p.body ?? "";
    const level = p.level ?? "info";
    this.notification = p;
    this.machine = loginMachine(body);
    const timeout = Number.isFinite(p.timeout) ? p.timeout :
      (level === "error" || level === "warning" ? 8000 : 5000);
    const desktopLevel = level === "error" && action?.name === "agent.focus" ? "blocked" : level;
    const deadlineMs = Date.now() + Math.min(timeout, 90_000) - 350;
    if (window()?.platform !== "windows" || !action?.name || desktopLevel === "error" ||
      title.length > 160 || body.length > 240 || body.includes(String.fromCharCode(10)) ||
      this.machine || timeout < 1000) return;

    // The notification owns this task, so closing it also cancels any late View action.
    cx.spawn(async () => {
      try {
        const script = join(appHome(), "mods", "desktop-toast", "notify.ps1");
        const payload = toUtf8Hex(JSON.stringify({ title, body, level: desktopLevel, deadlineMs, hasAction: true }));
        const args = ["-NoProfile", "-NonInteractive", "-Sta", "-File", script, "-PayloadHex", payload];
        const started = Date.now();
        let result;
        try {
          result = await exec("pwsh.exe", args, { timeout: WAIT_MS });
        } catch (error) {
          if (Date.now() - started >= WAIT_MS - 1000) throw error;
          result = await exec("powershell.exe", args, { timeout: WAIT_MS });
        }
        const outcome = result.stdout.trim();
        if (result.code !== 0) throw new Error(result.stderr.trim().slice(0, 240) || `exit ${result.code}`);
        if (outcome === "view" || outcome === "view-background") {
          run(action.name, action.args ?? {});
          if (outcome === "view-background") console.warn("desktop-toast: Herdr window could not be activated");
        } else if (outcome !== "dismiss") {
          if (outcome !== "unavailable") throw new Error("unexpected notifier response");
          return;
        }
        closeOverlay(p.overlay);
      } catch (error) {
        console.warn(`desktop-toast: ${error}`);
      }
    });
  }

  // Adapted from the bundled Herdr 0.1.20 toast. See NOTICE.
  render() {
    if (!this.notification) return div();

    const p = this.notification;
    const t = theme();
    const command = this.machine ? `hc machine login ${this.machine}` : null;

    return h_flex().id("toast").size_full().px(18).py(10).gap(12).items_center()
      .bg(t.popover).cursor_pointer().hover((style) => style.bg(t.hover))
      .on_click(() => {
        if (p.action?.name) run(p.action.name, p.action.args ?? {});
        closeOverlay(p.overlay);
      })
      .child(p.icon ? image(p.icon).size(18).flex_none() : div().size(8).rounded(4).flex_none().bg(t[DOT[p.level] ?? "accent"]))
      .child(v_flex().flex_1().min_w(0).overflow_hidden()
        .child(div().truncate().tooltip(p.title).child(this.machine ? `${this.machine} needs a login` : p.title).font_semibold().text_size(13).text_color(t.foreground))
        .when(Boolean(p.body) && !command, (el) => el.child(div().id("toast-body").max_h(34).overflow_y_scroll()
          .text_size(12).text_color(t.muted).child(p.body)))
        .when(Boolean(command), (el) => el.child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(command).text_size(12).text_color(t.muted).child(command))
          .child(div().id("toast-login-copy").flex_none().px(6).py(3).rounded(4).bg(t.raised)
            .text_size(12).text_color(t.foreground).cursor_pointer()
            .on_click((_event, cx) => {
              cx.stop_propagation();
              cx.write_to_clipboard(command);
              this.copied = true;
              cx.notify();
            })
            .child(this.copied ? "Copied" : "Copy")))));
  }
}
