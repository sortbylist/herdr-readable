import { join } from "path";
import { View, div, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, appHome, checking, closeOverlay, exec, props, readTextFile, run, spaces, terminals, theme, window, writeTextFile } from "herdr";

const WAIT_MS = 120_000;
const WORKER_VERSION = 1;
const DOT = { error: "blocked", warning: "working", success: "done", info: "accent" };

function toUtf8Hex(value) {
  return encodeURIComponent(value).replace(/%([0-9A-F]{2})|([^%])/g,
    (_, byte, ascii) => byte ?? ascii.charCodeAt(0).toString(16).padStart(2, "0"));
}

function loginMachine(body) {
  const match = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login ([a-z0-9][a-z0-9_.-]{0,31})$/.exec(body);
  return match && match[1] === match[2] ? match[1] : null;
}

function textPreview(text, limit) {
  const [line, nextLine] = text.trim().split(/\r\n|[\r\n\u2028\u2029]/, 2);
  const characters = [...line.trimEnd()];
  return nextLine === undefined && characters.length <= limit
    ? characters.join("")
    : characters.slice(0, limit - 3).join("").trimEnd() + "...";
}

function agentStatusLabel(status) {
  switch (status) {
    case "blocked": return "Needs you";
    case "done": return "Finished running tools";
    case "working": return "Working";
    case "idle": return "Idle";
    default: return "";
  }
}

function notificationDetails(p) {
  const terminal = p.action?.args?.terminal;
  const agent = terminal ? agents().find(candidate => candidate.address === terminal) : null;
  const terminalRecord = terminal ? terminals().find(candidate => candidate.address === terminal) : null;
  const program = agent?.program ?? terminalRecord?.program;
  const terminalTitle = agent?.title && !/^t[0-9a-z]+$/i.test(agent.title) ? agent.title : null;
  const tabTitle = agent?.tab_name && !/^\d+$/.test(agent.tab_name) ? agent.tab_name : null;
  const title = tabTitle || terminalTitle || p.title;
  const space = agent?.space_name ?? terminalRecord?.space_name ?? null;
  let status = "Info";
  let statusTone = "info";
  const notificationText = `${p.title ?? ""} ${p.body ?? ""}`;
  if (/\b(needs you|waiting|attention|blocked)\b/i.test(notificationText) ||
    (p.level === "error" && p.action?.name === "agent.focus")) {
    status = "Needs you";
    statusTone = "blocked";
  } else if (/\b(finished|done|complet(?:e|ed))\b/i.test(notificationText) ||
    p.level === "success" || (p.level === "info" && p.action?.name === "agent.focus")) {
    status = "Finished running tools";
    statusTone = "done";
  } else if (p.level === "error") {
    status = "Error";
    statusTone = "error";
  } else if (p.level === "warning") {
    status = "Warning";
    statusTone = "warning";
  } else if (agent?.status) {
    status = agentStatusLabel(agent.status) || "Info";
    statusTone = agent.status;
  }
  const candidates = [title, tabTitle, terminalTitle, agent?.title, agent?.tab_name, space, status]
    .filter(Boolean).map(value => String(value).trim());
  if (space && (tabTitle || agent?.tab_name)) candidates.push(`${space} / ${tabTitle || agent?.tab_name}`);
  const rawBody = String(p.body ?? "").trim();
  const spaceNames = spaces().map(candidate => candidate.name).filter(Boolean);
  if (rawBody.includes(" / ")) {
    const locationPrefix = rawBody.split(" / ")[0].trim();
    if (spaceNames.includes(locationPrefix)) candidates.push(locationPrefix);
  }
  const duplicate = !rawBody || candidates.some(value =>
    rawBody === value || rawBody.startsWith(`${value} / `) || rawBody.endsWith(` / ${value}`) ||
    (value.length >= 4 && rawBody.includes(value) && rawBody.length <= value.length + 8));
  const message = duplicate ? "" : rawBody;
  const icon = p.icon ? { icon: p.icon, tint: false } :
    program?.icon ? { icon: program.icon, tint: Boolean(program.tint) } :
    terminal ? { icon: "icons/shell.svg", tint: true } : null;
  return { title, status, statusTone, space, message, icon };
}

function workerData() {
  return join(appHome(), "data", "desktop-toast");
}

async function workerReady() {
  try {
    const raw = await readTextFile(join(workerData(), "worker.json"));
    if (!raw) return false;
    const info = JSON.parse(raw);
    return info.version === WORKER_VERSION && Number.isFinite(info.heartbeat) &&
      Date.now() - info.heartbeat < 15_000;
  } catch {
    return false;
  }
}

async function startWorker() {
  try {
    const launcher = join(appHome(), "mods", "desktop-toast", "launch-worker.ps1");
    const worker = join(appHome(), "mods", "desktop-toast", "worker.ps1");
    await exec("pwsh.exe", ["-NoProfile", "-NonInteractive", "-File", launcher,
      "-Worker", worker, "-AppHome", appHome(), "-DataDir", workerData()], { timeout: 5000 });
  } catch (error) {
    console.warn(`desktop-toast: worker start: ${error}`);
  }
}

async function handToWorker(p, payload, cx) {
  const data = workerData();
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    await writeTextFile(join(data, "inbox", `${id}.json`),
      JSON.stringify({ id, createdAt: Date.now(), appHome: appHome(), action: p.action ?? null, ...payload }), null);
  } catch (error) {
    console.warn(`desktop-toast: worker request: ${error}`);
    return false;
  }

  const shown = join(data, "shown", `${id}.json`);
  const unavailable = join(data, "unavailable", `${id}.json`);
  const failed = join(data, "error", `${id}.json`);
  for (let attempt = 0; attempt < 24; attempt++) {
    await cx.sleep(50);
    if (await readTextFile(shown)) {
      closeOverlay(p.overlay);
      return true;
    }
    if (await readTextFile(unavailable) || await readTextFile(failed)) return true;
  }
  try {
    await writeTextFile(join(data, "cancel", `${id}.json`), JSON.stringify({ id }), null);
  } catch {
  }
  if (await readTextFile(shown)) closeOverlay(p.overlay);
  return true;
}

async function waitForWorker(cx, timeoutMs) {
  const attempts = Math.ceil(timeoutMs / 50);
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await workerReady()) return true;
    await cx.sleep(50);
  }
  return false;
}

export default class DesktopToast extends View {
  init(initialProps, cx) {
    if (checking()) return;
    const p = initialProps?.title !== undefined ? initialProps : props();
    if (!p?.title || !p.overlay) return;

    const { action } = p;
    const body = p.body ?? "";
    const level = p.level ?? "info";
    this.machine = loginMachine(body);
    const details = notificationDetails(p);
    this.notification = {
      ...p,
      title: details.title,
      body: [details.status, details.space, details.message].filter(Boolean).join(" • ")
    };
    const timeout = Number.isFinite(p.timeout) ? p.timeout :
      (level === "error" || level === "warning" ? 8000 : 5000);
    const desktopLevel = level === "error" && action?.name === "agent.focus" ? "blocked" : level;
    const deadlineMs = Date.now() + Math.min(timeout, 90_000) - 350;
    const hostWindow = window();
    if (hostWindow?.platform !== "windows" || (hostWindow.active && hostWindow.visible) ||
      (!action?.name && level !== "error") || this.machine || timeout < 1000) return;

    const payload = {
      title: textPreview(details.title, 160),
      status: textPreview(details.status, 40),
      statusTone: details.statusTone,
      space: textPreview(details.space ?? "", 80),
      message: textPreview(details.message, 240),
      level: desktopLevel,
      deadlineMs,
      hasAction: true,
      backgroundOnly: true,
      icon: details.icon?.icon ?? null,
      tint: Boolean(details.icon?.tint)
    };

    cx.spawn(async (cx) => {
      try {
        if (!(await workerReady())) {
          await startWorker();
          await waitForWorker(cx, 3500);
        }
        if (await workerReady() && await handToWorker(p, payload, cx)) return;
        const script = join(appHome(), "mods", "desktop-toast", "notify.ps1");
        const hex = toUtf8Hex(JSON.stringify(payload));
        const args = ["-NoProfile", "-NonInteractive", "-Sta", "-File", script, "-PayloadHex", hex];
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
          if (action?.name) run(action.name, action.args ?? {});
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
