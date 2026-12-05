import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, ScrollHandle } from "gpui-base";
import { appHome, checking, closeOverlay, exec, focused, knownAgents, openOverlay, props, run, shared, spaces, theme, window } from "herdr";
import { withInputPaste } from "./input-paste.js";

const mod = "agent-session-history";
const resumeOptions = new Map([["codex", "resume"], ["claude", "--resume"], ["pi", "--resume"]]);
const resumable = agents => agents.filter(agent => agent.installed && resumeOptions.has(agent.key));
const pad = value => String(value).padStart(2, "0");
const rowHeight = 44;
const visibleRows = 7;
const pageSize = 50;
const historyScript = () => `${appHome()}/mods/${mod}/codex-history.cjs`;
const filters = [["all", "All"], ["active", "Unarchived"], ["archived", "Archived"]];

function localTime(seconds) {
  if (!Number.isFinite(seconds)) return "—";
  const date = new Date(seconds * 1000);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default class AgentSessionHistory extends View {
  init(options, cx) {
    this.target = props() ?? options ?? {};
    this.narrow = false;
    if (!this.target.picker) return;
    this.agents = [];
    this.sessions = [];
    this.at = 0;
    this.page = 0;
    this.query = "";
    this.filter = "all";
    this.sortKey = "updatedAt";
    this.sortDirection = -1;
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "Search sessions by title, folder, or ID…" });
    this.input.on("change", (_event, cx) => {
      this.query = this.input.value().trim().toLowerCase();
      this.resetSelection(cx);
    });
    this.input.on("submit", (_event, cx) => this.choose(this.rows()[this.page * pageSize + this.at], cx));
    this.message = "Checking installed agents…";
    this.handle.focus();
    if (checking()) return;
    const cached = resumable(shared("new-menu.agents")?.[this.target.machine ?? ""] ?? []);
    if (cached.length) this.setAgents(cached, cx);
    cx.spawn(async cx => {
      try {
        this.setAgents(resumable(await knownAgents({ on: this.target.machine })), cx);
      } catch {
        if (!this.agents.length) this.message = "Could not check installed agents";
        cx.notify();
      }
    });
  }

  openPicker() {
    const space = spaces().find(space => space.active);
    if (!space) return;
    const focus = focused();
    openOverlay({ mod, kind: "dialog", width: 680, height: 478, props: {
      picker: true, space: space.id, machine: space.machine,
      folder: (focus?.space === space.id && focus.cwd) || space.folder,
    } });
  }

  setAgents(agents, cx) {
    this.agents = agents;
    const agent = agents.find(agent => agent.key === this.agent?.key)
      ?? agents.find(agent => agent.key === "codex") ?? agents[0];
    if (agent?.key !== this.agent?.key) this.selectAgent(agent, cx);
    else if (agent) this.agent = agent;
    else this.message = "No supported agents installed";
    cx.notify();
  }

  selectAgent(agent, cx) {
    if (this.unarchiving) return;
    this.agent = agent;
    this.pasteOpen = false;
    this.archiveChoice = null;
    this.actionError = "";
    this.sessions = [];
    this.message = "";
    this.inline = agent?.key === "codex" && !this.target.machine && window()?.platform === "windows";
    const request = this.request = {};
    if (!this.inline) {
      this.handle.focus();
      cx.notify();
      return;
    }
    this.input.focus();
    cx.timer.after(120, () => { if (request === this.request) this.input.focus(); });
    this.message = "Loading Codex sessions…";
    cx.notify();
    cx.spawn(async cx => {
      try {
        const result = await exec("node", [historyScript()], { timeout: 28000 });
        if (request !== this.request) return;
        if (result.code !== 0) throw new Error("Could not read Codex sessions");
        const { launcher, sessions } = JSON.parse(result.stdout);
        this.launcher = launcher;
        this.sessions = sessions;
        this.sortSessions();
        this.message = sessions.length ? "" : "No Codex sessions found";
      } catch {
        if (request !== this.request) return;
        this.message = "Could not load Codex sessions";
      }
      this.resetSelection(cx);
    });
  }

  resetSelection(cx, page = 0) {
    this.at = 0;
    this.page = page;
    this.archiveChoice = null;
    this.actionError = "";
    if (this.rows().length) this.scroll.scroll_to_item(0);
    cx.notify();
  }

  sortSessions() {
    const key = this.sortKey;
    const secondary = key === "createdAt" ? "updatedAt" : "createdAt";
    this.sessions.sort((left, right) => {
      const leftTime = left[key];
      const rightTime = right[key];
      if (!Number.isFinite(leftTime)) return Number.isFinite(rightTime) ? 1 : left.id.localeCompare(right.id);
      if (!Number.isFinite(rightTime)) return -1;
      return this.sortDirection * (leftTime - rightTime)
        || (right[secondary] ?? 0) - (left[secondary] ?? 0)
        || left.id.localeCompare(right.id);
    });
  }

  sortBy(key, cx) {
    if (this.unarchiving) return;
    this.sortDirection = key === this.sortKey ? -this.sortDirection : -1;
    this.sortKey = key;
    this.sortSessions();
    this.resetSelection(cx);
  }

  rows() {
    if (!this.inline) return [];
    const words = this.query ? this.query.split(/\s+/) : [];
    return this.sessions.filter(session => {
      if (this.filter !== "all" && session.archived !== (this.filter === "archived")) return false;
      if (!words.length) return true;
      const text = `${session.title} ${session.cwd} ${session.id}`.toLowerCase();
      return words.every(word => text.includes(word));
    });
  }

  choose(session, cx) {
    if (this.unarchiving) return;
    if (this.inline) {
      if (!session) return;
      this.archiveChoice = null;
      this.actionError = "";
      if (!session.folderAvailable) {
        this.actionError = "The original working folder is unavailable.";
        cx.notify();
      } else if (session.archived) {
        this.archiveChoice = session;
        cx.notify();
      } else {
        this.resumeCodex(session, cx);
      }
    } else if (this.agent) {
      this.openTerminal(`${this.agent.name} history`, this.target.folder,
        [...this.agent.run, resumeOptions.get(this.agent.key)], cx);
    }
  }

  resumeCodex(session, cx) {
    const argv = this.launcher
      ? ["pwsh.exe", "-NoLogo", "-NoProfile", "-File", this.launcher, "-Session", session.id]
      : [...this.agent.run, "resume", session.id];
    this.openTerminal(session.title, session.cwd, argv, cx);
  }

  unarchiveAndResume(session, cx) {
    if (this.unarchiving || this.archiveChoice !== session) return;
    this.unarchiving = true;
    this.actionError = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        const result = await exec("node", [historyScript(), session.id], { timeout: 28000 });
        if (result.code !== 0 || JSON.parse(result.stdout).unarchived !== true) {
          throw new Error("Could not unarchive the session");
        }
        session.archived = false;
        this.resetSelection(cx);
        this.resumeCodex(session, cx);
      } catch {
        this.actionError = "Could not unarchive the session.";
      } finally {
        this.unarchiving = false;
        cx.notify();
      }
    });
  }

  openTerminal(name, folder, argv, cx) {
    try {
      run("tab.new", { space: this.target.space, folder, name, argv });
      closeOverlay(this.target.overlay);
    } catch (error) {
      this.actionError = String(error);
      cx.notify();
    }
  }

  renderPicker(t) {
    const rows = this.rows();
    const pageCount = Math.ceil(rows.length / pageSize);
    const start = this.page * pageSize;
    const pageRows = rows.slice(start, start + pageSize);
    const position = (text, color = t.dim) => div().w(122).flex_none().text_size(11.5).text_color(color).child(text);
    const heading = (key, text) => {
      const selected = key === this.sortKey;
      const arrow = this.sortDirection === -1 ? " ↓" : " ↑";
      return position(text + (selected ? arrow : ""), selected ? t.foreground : t.muted)
        .id(`history-sort-${key}`).rounded(5).cursor_pointer()
        .hover(el => el.bg(t.hover))
        .tooltip(`Sort by ${text.toLowerCase()}`)
        .on_click((_event, cx) => this.sortBy(key, cx));
    };
    const label = this.agent ? `${this.agent.name} sessions` : "Session history";
    const archiveChoice = this.archiveChoice;
    const viewport = Math.min(pageRows.length, archiveChoice || this.actionError ? visibleRows - 1 : visibleRows) * rowHeight;
    const pageButton = (text, label, delta) => div().id(`history-page-${delta}`).px(6).py(3).rounded(5)
      .text_size(12).text_color(t.muted).tooltip(label)
      .when(this.page + delta >= 0 && this.page + delta < pageCount, el => el
        .cursor_pointer().text_color(t.foreground).hover(el => el.bg(t.hover))
        .on_click((_event, cx) => {
          if (!this.unarchiving) this.resetSelection(cx, this.page + delta);
        })).child(text);
    return v_flex().id("session-history").track_focus(this.handle).w_full().max_h(478).p(18).gap(8).bg(t.popover)
      .on_key_down((event, cx) => {
        if (event.key === "escape" && (this.pasteOpen || this.archiveChoice)) {
          this.pasteOpen = false;
          if (!this.unarchiving) this.archiveChoice = null;
          cx.notify();
        } else if (event.key === "escape") closeOverlay(this.target.overlay);
        else if (event.key === "enter" && !this.inline) this.choose(undefined, cx);
        else {
          const offset = { up: -1, down: 1, pageup: -visibleRows, pagedown: visibleRows }[event.key];
          if (!offset || !rows.length) return;
          const index = Math.max(0, Math.min(rows.length - 1, start + this.at + offset));
          const page = Math.floor(index / pageSize);
          if (page !== this.page) {
            if (this.unarchiving) return;
            this.resetSelection(cx, page);
          }
          this.at = index % pageSize;
          this.scroll.scroll_to_item(this.at);
          cx.notify();
        }
        cx.stop_propagation();
      })
      .child(h_flex().flex_none().items_center().justify_between().gap(10)
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child(label))
        .child(h_flex().items_center().gap(5)
          .children(this.agents.length < 2 ? [] : this.agents.map(agent => div().id(`history-agent-${agent.key}`)
            .px(9).py(4).rounded(6).cursor_pointer().text_size(12).text_color(t.foreground)
            .when(agent.key === this.agent?.key, el => el.bg(t.selected))
            .hover(el => el.bg(t.hover)).on_click((_event, cx) => this.selectAgent(agent, cx)).child(agent.name)))
          .child(div().id("history-close").px(6).py(4).rounded(5).text_size(11).text_color(t.dim)
            .cursor_pointer().hover(el => el.bg(t.hover)).on_click(() => closeOverlay(this.target.overlay)).child("Esc"))))
      .when(this.inline, el => el.child(withInputPaste("history-search", this, this.input,
        h_flex().h(36).w_full().flex_none().px(10).gap(10).items_center().rounded(9).border_1().border_color(t.accent).bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).flex_none().text_color(t.muted))
          .child(Input.new(this.input).flex_1().min_w(0).h_full().text_size(13).text_color(t.foreground)), t, "top_left")))
      .when(Boolean(this.message), el => el.child(div().px(10).py(6).text_size(12).text_color(t.dim).child(this.message)))
      .when(this.inline && !this.message, el => el.child(h_flex().items_center().gap(5).flex_none().px(4)
        .children(filters.map(([key, text]) => div().id(`history-filter-${key}`).px(7).py(3).rounded(5)
          .text_size(11.5).cursor_pointer().text_color(t.muted)
          .when(this.filter === key, el => el.bg(t.selected).text_color(t.foreground))
          .hover(el => el.bg(t.hover)).on_click((_event, cx) => {
            if (this.unarchiving) return;
            this.filter = key;
            this.resetSelection(cx);
          }).child(text)))
        .child(div().flex_1())
        .child(div().text_size(11.5).text_color(t.dim).child(`${rows.length} ${rows.length === 1 ? "session" : "sessions"}`))
        .when(pageCount > 1, el => el.child(pageButton("‹", "Previous page", -1))
          .child(div().text_size(11.5).text_color(t.muted).child(`${this.page + 1} / ${pageCount}`))
          .child(pageButton("›", "Next page", 1)))))
      .when(this.inline && !rows.length && !this.message, el => el.child(div().px(10).py(6).text_size(12)
        .text_color(t.dim).child(this.query ? "No matching sessions" : "No sessions in this view")))
      .when(this.inline && rows.length > 0, el => el
        .child(h_flex().flex_none().px(10).gap(10).items_center()
          .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.dim).child("Session"))
          .child(heading("createdAt", "Started")).child(heading("updatedAt", "Last updated")))
        .child(v_flex().id("history-results").w_full().h(viewport).flex_none()
          .overflow_y_scrollbar().track_scroll(this.scroll)
          .children(pageRows.map((session, index) => h_flex().id(`history-session-${session.id}`).h(rowHeight).flex_none()
            .px(10).gap(10).items_center().rounded(7).cursor_pointer()
            .when(this.at === index, el => el.bg(t.selected)).hover(el => el.bg(t.hover))
            .tooltip(`${session.title}\n${session.cwd}\n${session.id}`)
            .on_click((_event, cx) => this.choose(session, cx))
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().truncate().text_size(13).text_color(t.foreground).child(session.title))
              .child(div().truncate().text_size(11).text_color(t.dim).child(
                `${session.archived ? "Archived · " : ""}${session.folderAvailable ? "" : "Folder unavailable · "}${session.cwd ?? ""}`)))
            .child(position(localTime(session.createdAt))).child(position(localTime(session.updatedAt), t.muted))))))
      .when(Boolean(this.actionError || archiveChoice), el => el.child(h_flex().flex_none().h(30).items_center().gap(8).px(6)
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(this.actionError ? t.ansi1 : t.dim)
          .child(this.actionError || archiveChoice?.title || ""))
        .when(Boolean(archiveChoice), el => el.child(div().id("history-unarchive").px(8).py(5).rounded(5)
          .bg(t.selected).text_size(12).text_color(t.foreground).cursor_pointer().hover(el => el.bg(t.hover))
          .on_click((_event, cx) => this.unarchiveAndResume(archiveChoice, cx))
          .child(this.unarchiving ? "Unarchiving…" : "Unarchive and resume")))))
      .when(!this.inline && Boolean(this.agent), el => el.child(div().id("history-native-resume").px(10).py(8)
        .rounded(7).bg(t.selected).text_size(13).text_color(t.foreground).cursor_pointer()
        .hover(el => el.bg(t.hover)).on_click((_event, cx) => this.choose(undefined, cx))
        .child(`Open ${this.agent.name} session picker`)));
  }

  render() {
    const colors = theme();
    if (this.target.picker) return this.renderPicker(colors);
    const label = "Session history";
    return h_flex().id("agent-history-bar").size_full().px(5).items_center()
      .on_size_change(({ width }, cx) => {
        const narrow = width < 150;
        if (narrow !== this.narrow) { this.narrow = narrow; cx.notify(); }
      })
      .child(h_flex().id("open-agent-history").w_full().h(28).gap(8).px(8).items_center().rounded(6)
        .when(this.narrow, el => el.px(0).justify_center()).text_color(colors.muted)
        .tooltip(label).accessibility_label(label).cursor_pointer().hover(el => el.bg(colors.hover))
        .on_click(() => this.openPicker()).child(svg(`mods/${mod}/history.svg`).size(15).flex_none())
        .when(!this.narrow, el => el.child(div().text_size(12).child(label))));
  }
}
