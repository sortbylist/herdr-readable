import { div, image, svg } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, hc, run, shared, setAgentOrder, window, layoutOptions, appHome, exec } from "herdr";
import { archiveReady, canArchive, canFork, forkAmbiguous, forkReady, prepareArchive, processArchive, startArchive, startFork } from "./agent-archive.js";
import { AgentRecovery, titleFor } from "./agent-recovery.js";

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
const urgency = status => rank[status] ?? 0;
const sections = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };
const RECENT_DONE_MS = 3 * 60 * 1000;
export const groupedBySpace = () => shared("agents.sort") === "grouped";
const resumeHint = agent => agent.opening ? "Opening…" : agent.resume ? "Click to resume" : null;

// Keep the same title rules as the shipped Agents list.
const clean = s => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function labelsFor(list, allPanes, allSpaces, piTitles) {
  const leads = new Map();
  for (const pane of allPanes) {
    if (!pane.terminal) continue;
    const lead = leads.get(pane.tab);
    if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
  }
  const tabs = new Map(allSpaces.flatMap(s => s.tabs).map(tab => [tab.id, tab]));
  const counts = new Map();
  for (const a of list) counts.set(a.tab, (counts.get(a.tab) ?? 0) + 1);
  const labels = new Map();
  const seen = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const many = counts.get(a.tab) > 1;
    const lead = many ? a : leads.get(a.tab);
    const program = lead?.program?.name;
    const suffix = ` | ${a.space_name}`;
    const withoutSpace = title => a.space_name && title.endsWith(suffix) ? title.slice(0, -suffix.length).trimEnd() : title;
    // Pi reports only the folder, so its session title stands in for the terminal title.
    const own = clean(piTitles?.[a.address]);
    const live = own || withoutSpace(clean(lead?.title));
    const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = own || (live && live !== (lead?.terminal ?? lead?.address) && live !== program && !path && !live.includes("@") && live.toLowerCase() !== lead?.program?.key);
    const label = a.resume ? (a.resumeName && !many ? a.resumeName : withoutSpace(titleFor(a)))
      : tab ? ((tab.name === program || !tab.named || many) && telling ? live : tab.name) : withoutSpace(a.title || a.program?.name || "");
    const detail = /^\d+$/.test(label) ? null : label;
    const key = JSON.stringify([a.space_name, detail]);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    labels.set(a.address, { label, detail, key });
  }
  for (const entry of labels.values()) {
    if (entry.detail === null && seen.get(entry.key) > 1) entry.detail = entry.label;
  }
  return labels;
}

function age(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function appIcon(program, size, t, savedAgent) {
  if (!program?.icon) {
    if (savedAgent === "codex" || savedAgent === "claude") return image(`icons/${savedAgent}.svg`).size(size).flex_none();
    return svg("icons/agent.svg").size(size).flex_none().text_color(t.muted);
  }
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
}

function mark(t, status, compact = false, saved = false) {
  if (status === "blocked") return h_flex().h(18).px(compact ? 4 : 6).flex_none().items_center().justify_center().rounded(5)
    .bg(t.blocked + "26").text_color(t.blocked).text_size(10.5).font_semibold().child(compact ? "!" : "Needs you");
  const slot = h_flex().w(14).flex_none().items_center().justify_center();
  if (status === "working" && !saved) return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
  const dot = div().size(7).rounded_full();
  if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
  return status === "done" || status === "working" ? slot.child(dot.bg(t[status])) : slot;
}

// Agent address -> helpers folded (true) or shown (false), as the person last chose. Read fresh
// each time: several copies of this mod share the store, and none may write over another's click.
function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const saveHelperChoices = choices => localStorage.setItem("helpers.folded", JSON.stringify(choices));

export class AgentList {
  constructor(cx, persist) {
    this.persist = persist;
    this.idleOpen = localStorage.getItem("idle.open") === "true";
    this.folded = new Set();
    try { this.folded = new Set(JSON.parse(localStorage.getItem("agents.folded") ?? "[]")); } catch {}
    this.recovery = new AgentRecovery(cx, persist);
    this.nextExpiry = null;
    this.expiryTimer = null;
    this.pendingPins = new Map();
    this.writingPins = new Set();
    this.restoringPins = new Set();
    this.piTitles = {};
    this.piBusy = false;
    try { this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}"); }
    catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};

    if (persist) {
      this.syncArchives(cx);
      cx.timer.every(500, cx => this.syncArchives(cx));
      cx.timer.every(10000, cx => this.syncPiTitles(cx));
      cx.timer.every(30000, cx => { if (window()?.visible && agents().length) cx.notify(); });
    }
  }

  syncArchives(cx) {
    if (processArchive(cx)) return;
    for (const agent of agents()) {
      if (prepareArchive(agent, cx)) break;
    }
  }

  // Pi's terminal title names only the folder, so read each Pi session's own title.
  syncPiTitles(cx) {
    if (this.piBusy) return;
    const folders = new Map(panes().filter(pane => pane.cwd).map(pane => [pane.pane, pane.cwd]));
    const requests = agents().filter(agent => agent.app === "pi" && folders.has(agent.pane))
      .map(agent => ({ terminal: agent.address, folder: folders.get(agent.pane) }));
    if (!requests.length) return;
    this.piBusy = true;
    cx.spawn(async cx => {
      try {
        const script = `${appHome()}/mods/sheet-side-explorer/pi-title.cjs`;
        const result = await exec("node", [script, JSON.stringify(requests)], { timeout: 10000 });
        const titles = result.code === 0 ? JSON.parse(result.stdout) : {};
        if (JSON.stringify(titles) === JSON.stringify(this.piTitles)) return;
        this.piTitles = titles;
        cx.notify();
      } catch {} finally {
        this.piBusy = false;
      }
    });
  }

  entries(all = terminals()) {
    return this.recovery.entries(agents(), all);
  }

  recentCompletions(list, now, cx) {
    let nextExpiry = Infinity;
    const display = list.map(agent => {
      if (agent.resume || (agent.status !== "done" && agent.status !== "idle")) return agent;
      const completedAt = this.changed[agent.address]?.completedAt;
      if (completedAt == null) return agent;
      const expiry = completedAt + RECENT_DONE_MS;
      const status = expiry > now ? "done" : "idle";
      if (expiry > now) nextExpiry = Math.min(nextExpiry, expiry);
      const viewedDone = status === "done" && agent.status === "idle";
      return agent.status === status && !viewedDone ? agent : { ...agent, status, viewedDone };
    });
    if (nextExpiry !== this.nextExpiry) {
      this.expiryTimer?.cancel();
      this.nextExpiry = nextExpiry;
      this.expiryTimer = Number.isFinite(nextExpiry)
        ? cx.timer.after(nextExpiry - now, cx => {
          this.expiryTimer = null;
          this.nextExpiry = null;
          cx.notify();
        })
        : null;
    }
    return display;
  }

  restorePins(all) {
    const stored = localStorage.getItem("agents.pendingPins");
    if (!stored) return;
    let pins;
    try { pins = JSON.parse(stored); } catch { return; }
    if (!Array.isArray(pins) || !pins.length) return;

    const live = new Map(all.filter(terminal => terminal.state === "live").map(terminal => [terminal.address, terminal]));
    // The core's label is the confirmation, even if the write was sent earlier.
    const pending = pins.filter(address => {
      if (typeof address !== "string" || !address) return false;
      const terminal = live.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.restoringPins.delete(address);
        return !terminal;
      }
      if (!this.restoringPins.has(address)) {
        this.restoringPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length !== pins.length) localStorage.setItem("agents.pendingPins", JSON.stringify(pending));
  }

  togglePin(agent, cx) {
    const request = this.pendingPins.get(agent.address);
    this.writePin(agent.address, !(request?.visible ? request.pinned : agent.pinned), cx);
  }

  writePin(address, pinned, cx) {
    const request = { pinned, accepted: false, visible: true };
    this.pendingPins.set(address, request);
    this.hovered = null;
    cx.notify();
    // The feedback can expire while an older request still holds up this one.
    cx.timer.after(4000, cx => {
      if (this.pendingPins.get(address) !== request) return;
      request.visible = false;
      if (request.accepted) this.pendingPins.delete(address);
      cx.notify();
    });

    // Use the same core label as terminal.pin, with a result we can check.
    // Serialize clicks on one row so a slow pin cannot overwrite a newer unpin.
    if (this.writingPins.has(address)) return;
    this.writingPins.add(address);
    cx.spawn(async cx => {
      try {
        for (let next = this.pendingPins.get(address); next; next = this.pendingPins.get(address)) {
          let accepted = false;
          try {
            const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
            accepted = result.code === 0;
          } catch {}
          if (this.pendingPins.get(address) !== next) continue;
          if (accepted && next.visible) next.accepted = true;
          else this.pendingPins.delete(address);
          cx.notify();
          break;
        }
      } finally {
        this.writingPins.delete(address);
      }
    });
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const status = a.status === "done" ? "idle" : a.status;
      const previous = this.changed[a.address];
      const previousStatus = previous?.s ?? previous?.status;
      let completedAt;
      if (a.status === "done" || (status === "idle" && previousStatus === "working")) {
        completedAt = a.since ?? previous?.completedAt ?? now;
      } else if (status === "idle") {
        completedAt = previous?.completedAt;
      }
      if (previousStatus === status && previous?.completedAt === completedAt) continue;
      this.changed[a.address] = { s: status, at: completedAt ?? now, completedAt };
      dirty = true;
    }
    if (!dirty) return;
    const addresses = new Set(list.map(a => a.address));
    for (const [address, entry] of Object.entries(this.changed)) {
      if (!addresses.has(address) && now - entry.at > 30 * 86400000) {
        delete this.changed[address];
      }
    }
    // A fold outlives its agent only as long as the agent's age record does.
    if (this.persist) {
      const choices = helperChoices();
      const stale = Object.keys(choices).filter(a => !addresses.has(a) && !(a in this.changed));
      if (stale.length) { for (const a of stale) delete choices[a]; saveHelperChoices(choices); }
    }
    if (this.persist) localStorage.setItem("agents.changed", JSON.stringify(this.changed));
  }

  row(t, a, { label, detail }, branch, members, now, folded, forced) {
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const duration = age(now - (this.changed[a.address]?.at ?? a.since ?? now));
    const machine = !a.resume && a.address.includes("/") ? a.address.split("/")[0] : null;
    const rawTitle = detail ?? a.program?.name ?? label;
    const forked = /^↳\s+/.test(rawTitle);
    const title = forked ? rawTitle.replace(/^↳\s+/, "") : rawTitle;
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    const ready = archiveReady(a);
    const archiveHint = ready ? "Archive" : "Archive unavailable";
    const forkable = forkReady(a) || forkAmbiguous(a);
    const forkHint = forkable ? "Fork in New Tab" : "Fork unavailable";
    const tools = h_flex().h(19).gap(4).flex_none().items_center()
      .when(members.length > 0, el => el.child(h_flex().id(`helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(11.5).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
        .when(!forced, btn => btn.h(17).px(3).rounded(4).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11))
        .when(folded, btn => btn.child(String(members.length)))))
      .when(!a.resume && (a.pinned || this.hovered === a.address), el => el.child(
        div().id(`pin-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(a.pinned ? "Unpin" : "Pin to the top")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.togglePin(a, cx);
          })
          .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(13))))
      .when(canFork(a) && this.hovered === a.address, el => el.child(
        Button.new(`agent-fork-${a.address}`).size(19).flex_none().flex().items_center().justify_center()
          .rounded(4).text_color(forkable ? t.dim : t.input).cursor_pointer().tab_stop(true)
          .disabled(!forkable)
          .hover(style => style.bg(t.selected).text_color(t.foreground))
          .focus(style => style.bg(t.selected).text_color(t.foreground))
          .accessibility_label("Fork in New Tab").tooltip(forkHint)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .when(forkable, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            startFork(a, title);
            cx.notify();
          })).child(svg("mods/sheet-side-explorer/fork.svg").size(14))))
      .when(canArchive(a), el => el.child(
        Button.new(`agent-archive-${a.address}`).size(19).flex_none().flex().items_center().justify_center()
          .rounded(4).text_color(ready ? t.dim : t.input).cursor_pointer().tab_stop(true)
          .disabled(!ready)
          .hover(style => style.bg(t.selected).text_color(t.foreground))
          .focus(style => style.bg(t.selected).text_color(t.foreground))
          .accessibility_label("Archive").tooltip(archiveHint)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .when(ready, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            startArchive(a);
            cx.notify();
          })).child(svg("mods/workspace-chrome/archive.svg").size(14))));
    return v_flex().id(`agent-${a.address}`).mb(3).px(8).py(6).gap(3).rounded(7).flex_none().min_w(0)
      .bg(a.focused ? t.selected : t.raised)
      .when(!a.opening, el => el.hover(s => s.bg(t.hover)).cursor_pointer())
      .tooltip([resumeHint(a), a.space_name, title, branch, machine].filter(Boolean).join(" · "))
      .on_hover((over, cx) => {
        if (over) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
      .on_click((_e, cx) => this.select(a, cx))
      .child(h_flex().h(18).gap(5).items_center()
        .child(div().id(`agent-icon-${a.address}`).flex_none().child(appIcon(a.program, 16, t, a.resume?.agent))
          .when(members.length > 0 && !forced, icon => icon.on_click(toggle)))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(a.space_name))
        .child(div().flex_none().text_size(11).text_color(t.dim)
          .child(a.opening ? "Opening…" : a.resume ? "Resume" : duration))
        .child(mark(t, a.viewedDone ? null : a.status, true, Boolean(a.resume))))
      .child(h_flex().min_w(0).gap(4).items_start()
        .when(forked, el => el.child(div().pt(3).flex_none().child(svg("mods/sheet-side-explorer/fork.svg").size(12).text_color(t.dim))))
        .child(div().flex_1().min_w(0).max_h(36).overflow_hidden().whitespace_normal().line_height("18px")
          .font_medium().text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(title)))
      .child(h_flex().h(19).gap(5).items_center().text_size(11).text_color(t.dim)
        .when(Boolean(branch), el => el.child(svg("mods/workspace-chrome/branch.svg").size(12).flex_none()))
        .child(div().flex_1().min_w(0).truncate().child([branch, machine].filter(Boolean).join(" · ")))
        .child(tools));
  }

  select(agent, cx) {
    if (agent.opening) return;
    if (agent.resume) this.recovery.open(agent, cx);
    else run("pane.focus", { pane: agent.pane });
  }

  subRow(t, parent, { terminal: k, status, viewedDone, lines }, shown, listed, byPriority) {
    const pic = appIcon(k.program, 14, t);
    return h_flex().id(`helper-${parent}-${k.address}`).h(26).pl(28).pr(8).rounded(7).flex_none().items_center()
      .when(k.address === shown, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
      .on_click(() => run(listed.has(k.address) ? "pane.focus" : "terminal.peek", { terminal: k.address }))
      .children(lines.map(line => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(line), el => el.border_l(1.5).border_color(t.input))
        .when(line === "└" || line === "├", el => el.border_b(1.5).rounded_bl(6))))
      .child(div().mr(8).child(pic))
      .child(div().flex_1().min_w(0).truncate().text_color(k.address === shown ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, viewedDone ? null : status, byPriority));
  }

  rows(t, rail, cx) {
    const all = terminals();
    if (this.persist) this.restorePins(all);
    const entries = this.entries(all);
    const now = Date.now();
    this.track(entries.filter(agent => !agent.resume), now);
    const list = this.recentCompletions(entries, now, cx).map(agent => {
      const request = this.pendingPins.get(agent.address);
      if (!request?.visible) return agent;
      if (request.accepted && agent.pinned === request.pinned) {
        this.pendingPins.delete(agent.address);
        return agent;
      }
      return { ...agent, pinned: request.pinned };
    });
    const listed = new Map(list.map(a => [a.address, a]));
    const families = new Map();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    const tree = (parent, lead = []) => {
      const members = families.get(parent) ?? [];
      return members.flatMap((k, i) => {
        const last = i === members.length - 1;
        const entry = listed.get(k.address);
        const status = entry?.status ?? (k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status);
        return [{ terminal: k, status, viewedDone: entry?.viewedDone, lines: [...lead, last ? "└" : "├"] },
          ...tree(k.address, [...lead, last ? "" : "│"])];
      });
    };
    const helpers = new Map(list.map(a => [a.address, a.resume ? [] : tree(a.address)]));
    const nested = new Set([...helpers.values()].flatMap(ks => ks.map(k => k.terminal.address)));
    const status = a => [a.status, ...helpers.get(a.address).map(k => k.status === "done" ? "idle" : k.status)]
      .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    const top = list.filter(a => rail || a.pinned || !nested.has(a.address)).map(a => ({ agent: a, state: status(a) }));
    const byPriority = !groupedBySpace();
    if (byPriority) top.sort((a, b) => urgency(b.state) - urgency(a.state)
      || (this.changed[b.agent.address]?.at ?? b.agent.since ?? 0) - (this.changed[a.agent.address]?.at ?? a.agent.since ?? 0)
      || b.agent.seq - a.agent.seq);
    else if (list.some(agent => agent.resume)) {
      const order = new Map(spaces().map((space, index) => [space.id, index]));
      top.sort((a, b) => (order.get(a.agent.space) ?? Infinity) - (order.get(b.agent.space) ?? Infinity)
        || a.agent.tab_index - b.agent.tab_index);
    }
    const pinned = top.filter(item => item.agent.pinned);
    const rest = top.filter(item => !item.agent.pinned);

    const ordered = [...pinned, ...rest];
    setAgentOrder(ordered.filter(({ agent }) => !agent.resume).map(({ agent }) => agent.address));
    // A fixed cell centered in the rail: the rail is wider where window buttons sit above it.
    if (rail) return ordered.map(({ agent: a }) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)
      .rounded(6).flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
      .tooltip([resumeHint(a), a.space_name, a.tab_name].filter(Boolean).join(" · ")).on_click((_e, cx) => this.select(a, cx))
      .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t, a.resume?.agent)))
      .child(mark(t, a.viewedDone ? null : a.status, true, Boolean(a.resume)))));

    const allPanes = panes(), allSpaces = spaces();
    const titles = labelsFor(ordered.map(({ agent }) => agent), allPanes, allSpaces, this.piTitles);
    const branches = new Map(allPanes.map(pane => [pane.pane, pane.branch]));
    const savedBranches = new Map(allSpaces.map(space => [space.id, { folder: space.folder, branch: space.branch }]));
    const shown = focused()?.agent;
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", members: pinned }] : [];
    for (const item of rest) {
      const { agent, state } = item;
      const section = state ?? "idle";
      const id = byPriority ? `status-${section}` : `space-${agent.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(item);
      else groups.push({ id, label: byPriority ? sections[section] : agent.space_name, members: [item], state: byPriority ? section : null });
    }
    return groups.flatMap(({ id, label, members, state }) => {
      const idle = state === "idle";
      const open = idle ? this.idleOpen : !this.folded.has(id);
      const top = members.reduce((top, { agent }) =>
        !agent.viewedDone && urgency(agent.status) > urgency(top) ? agent.status : top, null);
      const header = h_flex().id(`agent-section-${id}`).mt(4).h(26).px(8).gap(7).flex_none().items_center().text_size(11.5)
        .text_color(idle ? t.muted : t[state] ?? t.dim).child(div().font_medium().truncate().child(label))
        .when(byPriority || !open, el => el.child(div().text_color(t.dim).child(String(members.length))))
        .rounded(7).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => {
          if (idle) {
            this.idleOpen = !open;
            if (this.persist) localStorage.setItem("idle.open", String(this.idleOpen));
          } else if (open) this.folded.add(id);
          else this.folded.delete(id);
          if (!idle && this.persist) localStorage.setItem("agents.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .child(div().flex_1())
        .when(!open && !byPriority && top && top !== "idle", el => el.child(mark(t, top, true, members.every(({ agent }) => agent.resume))))
        .when(!open || idle, el => el.child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).text_color(t.dim)));
      const choices = helperChoices();
      return [header, ...(open ? members.flatMap(({ agent: a }) => {
        const kids = helpers.get(a.address);
        const forced = kids.some(k => k.status === "blocked");
        // Until the person chooses, the layout's option decides; a helper that needs you always shows.
        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
        const saved = a.resume && savedBranches.get(a.space);
        const branch = branches.get(a.pane) ?? (saved?.folder === a.resume?.folder ? saved?.branch : null);
        return [this.row(t, a, titles.get(a.address), branch, kids, now, folded, forced),
          ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority)))];
      }) : [])];
    });
  }
}
