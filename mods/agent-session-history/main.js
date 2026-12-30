import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Popup, ScrollHandle } from "gpui-base";
import { appHome, checking, closeOverlay, exec, knownAgents, openOverlay, props, run, shared, spaces, theme, window } from "herdr";
import { withInputPaste } from "./input-paste.js";

const mod = "agent-session-history";
const resumeOptions = new Map([["codex", "resume"], ["claude", "--resume"], ["pi", "--resume"]]);
const resumable = agents => agents.filter(agent => agent.installed && resumeOptions.has(agent.key));
const pad = value => String(value).padStart(2, "0");
const rowHeight = 44;
const visibleRows = 7;
const pageSize = 50;
const cacheLifetime = 5 * 60_000;
const preloadDelay = 250;
const historyScript = (agent = "codex") => `${appHome()}/mods/${mod}/${agent === "codex" ? "codex-history" : "local-history"}.cjs`;
const filters = [["active", "Active"], ["archived", "Archived"]];
const archiveAgents = new Set(["codex", "claude"]);
const FORK_PREFIX = "↳ ";
const forkTabName = title => {
  const base = (title ?? "").replace(/^↳\s+/, "").trim();
  return base ? `${FORK_PREFIX}${base}` : FORK_PREFIX.trim();
};
const allScope = ["all", "All", "All sessions on this machine"];
const historyCache = new Map();
const historyRevisions = new Map();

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
    this.cache = historyCache;
    this.loads = new Map();
    this.revisions = historyRevisions;
    this.preloadFor = null;
    this.at = 0;
    this.page = 0;
    this.query = "";
    this.filter = "active";
    this.scope = "all";
    this.scopes = [allScope];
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
    openOverlay({ mod, kind: "dialog", width: 680, height: 478, props: {
      picker: true, space: space?.id ?? null, machine: space?.machine ?? null, folder: space?.folder ?? null,
    } });
  }

  setAgents(agents, cx) {
    this.agents = agents;
    const agent = agents.find(agent => agent.key === this.agent?.key)
      ?? agents.find(agent => agent.key === "codex") ?? agents[0];
    if (agent?.key !== this.agent?.key) this.selectAgent(agent, cx);
    else if (agent) {
      this.agent = agent;
      this.preload(cx);
    }
    else this.message = "No supported agents installed";
    cx.notify();
  }

  selectAgent(agent, cx) {
    if (this.archivePending || !agent || agent.key === this.agent?.key) return;
    this.agent = agent;
    this.pasteOpen = false;
    this.sessionMenu = null;
    this.undoSession = null;
    this.actionError = "";
    this.refreshError = "";
    this.message = "";
    this.inline = Boolean(agent) && !this.target.machine && window()?.platform === "windows";
    this.listFailed = false;
    const request = this.request = {};
    if (!this.inline) {
      this.sessions = [];
      this.scopes = [allScope];
      this.scope = "all";
      this.launcher = undefined;
      this.handle.focus();
      cx.notify();
      return;
    }
    this.input.focus();
    cx.timer.after(120, () => { if (request === this.request) this.input.focus(); });
    const cacheKey = this.cacheKey(agent);
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.applySessionData(cached.launcher, cached.sessions, cached.scopes, cx, true);
      if (Date.now() - cached.at >= cacheLifetime) this.loadAgent(agent, cx, false);
    } else {
      this.sessions = [];
      this.scopes = [allScope];
      this.scope = "all";
      this.launcher = undefined;
      this.message = `Loading ${agent.name} sessions…`;
      cx.notify();
      this.loadAgent(agent, cx, true);
    }
    this.preload(cx);
  }

  preload(cx) {
    if (!this.inline || !this.agents.length) return;
    const signature = this.agents.map(agent => agent.key).join("\n");
    if (this.preloadFor === signature) return;
    this.preloadFor = signature;
    cx.timer.after(preloadDelay, cx => {
      if (!this.inline) return;
      cx.spawn(async cx => {
        await this.loads.get(this.agent?.key)?.promise;
        const agents = this.agents.filter(agent => agent.key !== this.agent?.key)
          .sort((left, right) => (left.key === "codex") - (right.key === "codex"));
        for (const agent of agents) {
          const cached = this.cache.get(this.cacheKey(agent));
          if (cached && Date.now() - cached.at < cacheLifetime) continue;
          try {
            await this.loadAgent(agent, cx, false);
          } catch {}
        }
      });
    });
  }

  cacheKey(agent) {
    const key = typeof agent === "string" ? agent : agent.key;
    return JSON.stringify([this.target.machine ?? null, this.target.folder ?? null, key]);
  }

  scopeOptions(scopes) {
    const options = [];
    if (scopes.cwd) options.push(["cwd", "CWD", `Sessions started in ${this.target.folder}`]);
    if (scopes.repo) options.push(["repo", "Repo", "This Git repository, including its linked worktrees"]);
    options.push(allScope);
    return options;
  }

  applySessionData(launcher, sessions, scopes, cx, reset) {
    this.launcher = launcher;
    this.sessions = sessions;
    this.scopes = this.scopeOptions(scopes);
    if (!this.scopes.some(([key]) => key === this.scope)) this.scope = scopes.cwd ? "cwd" : "all";
    this.sortSessions();
    this.message = "";
    this.refreshError = "";
    this.listFailed = false;
    if (reset) {
      this.resetSelection(cx);
      return;
    }
    const count = this.rows().length;
    this.page = Math.min(this.page, Math.max(0, Math.ceil(count / pageSize) - 1));
    const pageLength = Math.min(pageSize, Math.max(0, count - this.page * pageSize));
    this.at = Math.min(this.at, Math.max(0, pageLength - 1));
    cx.notify();
  }

  loadAgent(agent, cx, reset, manual = false) {
    const key = agent.key;
    const cacheKey = this.cacheKey(agent);
    const existing = this.loads.get(key);
    if (existing) {
      existing.reset ||= reset;
      return existing.promise;
    }
    if (!this.inline) return Promise.resolve();
    const revision = this.revisions.get(cacheKey) ?? 0;
    const load = { reset, promise: null, resolve: null };
    load.promise = new Promise(resolve => { load.resolve = resolve; });
    this.loads.set(key, load);
    if (this.agent?.key === key) cx.notify();
    cx.spawn(async cx => {
      try {
        const args = [historyScript(key), key === "codex" ? "list" : key, this.target.folder ?? ""];
        if (key === "codex" && !manual) args.push("--indexed");
        const result = await exec("node", args, { timeout: 28000 });
        if (result.code !== 0) throw new Error("Could not read sessions");
        const { launcher, sessions, scopes } = JSON.parse(result.stdout);
        if ((this.revisions.get(cacheKey) ?? 0) !== revision) return;
        this.cache.set(cacheKey, { launcher, sessions, scopes, at: Date.now() });
        if (this.agent?.key === key) this.applySessionData(launcher, sessions, scopes, cx, load.reset);
      } catch {
        if (this.agent?.key === key) {
          if (this.cache.has(cacheKey)) this.refreshError = `Could not refresh ${agent.name} sessions`;
          else {
            this.message = `Could not load ${agent.name} sessions`;
            this.listFailed = true;
            this.handle.focus();
          }
          cx.notify();
        }
      } finally {
        this.loads.delete(key);
        load.resolve();
        if (this.agent?.key === key) cx.notify();
      }
    });
    return load.promise;
  }

  resetSelection(cx, page = 0) {
    this.at = 0;
    this.page = page;
    this.sessionMenu = null;
    this.actionError = "";
    this.refreshError = "";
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
    if (this.archivePending) return;
    this.sortDirection = key === this.sortKey ? -this.sortDirection : -1;
    this.sortKey = key;
    this.sortSessions();
    this.resetSelection(cx);
  }

  rows() {
    if (!this.inline) return [];
    const words = this.query ? this.query.split(/\s+/) : [];
    return this.sessions.filter(session => {
      if (this.scope === "cwd" && !session.sameCwd) return false;
      if (this.scope === "repo" && !session.sameRepo) return false;
      if (archiveAgents.has(this.agent?.key) && session.archived !== (this.filter === "archived")) return false;
      if (!words.length) return true;
      const text = `${session.title} ${session.cwd} ${session.id}`.toLowerCase();
      return words.every(word => text.includes(word));
    });
  }

  choose(session, cx) {
    if (this.archivePending) return;
    if (!this.inline || this.listFailed) {
      if (this.agent) this.openTerminal(`${this.agent.name} history`, this.target.folder,
        [...this.agent.run, resumeOptions.get(this.agent.key)], cx);
      return;
    }
    if (!session) return;
    this.sessionMenu = null;
    this.actionError = "";
    if (archiveAgents.has(this.agent.key) && session.archived) {
      this.setArchived(session, false, cx, true);
    } else {
      this.resumeSession(session, cx);
    }
  }

  resumeSession(session, cx) {
    if (!session.folderAvailable) {
      this.actionError = "The original working folder is unavailable.";
      cx.notify();
      return;
    }
    if (this.agent.key === "codex") {
      this.resumeCodex(session, cx);
      return;
    }
    const argv = [...this.agent.run];
    if (this.agent.key === "pi") {
      argv.push("--session", session.path);
    } else {
      const launcher = argv.findIndex(arg => /[\\/]herdr-session-recovery[\\/]launch-agent\.ps1$/i.test(arg));
      if (launcher >= 0 && !argv.includes("-UserResume")) argv.splice(launcher + 1, 0, "-UserResume");
      argv.push("--resume", session.id);
    }
    this.openTerminal(session.title, session.cwd, argv, cx);
  }

  resumeCodex(session, cx) {
    const argv = this.launcher
      ? ["pwsh.exe", "-NoLogo", "-NoProfile", "-File", this.launcher, "-Session", session.id]
      : [...this.agent.run, "resume", session.id];
    this.openTerminal(session.title, session.cwd, argv, cx);
  }

  forkSession(session, cx) {
    if (this.archivePending) return;
    this.sessionMenu = null;
    this.actionError = "";
    if (!session.folderAvailable) {
      this.actionError = "The original working folder is unavailable.";
      cx.notify();
      return;
    }
    let argv;
    if (this.agent.key === "codex") {
      argv = this.agent.run.includes("--no-daemon")
        ? [...this.agent.run, "fork", session.id]
        : [...this.agent.run, "--no-daemon", "fork", session.id];
    } else if (this.agent.key === "pi") {
      argv = [...this.agent.run, "--fork", session.path];
    } else {
      argv = [...this.agent.run, "--resume", session.id, "--fork-session"];
    }
    this.openTerminal(forkTabName(session.title), session.cwd, argv, cx);
  }

  setArchived(session, archived, cx, resume = false) {
    if (!archiveAgents.has(this.agent?.key)) return;
    if (this.archivePending || session.archived === archived) return;
    const agent = this.agent?.key;
    const action = this.archivePending = archived ? "archive" : "unarchive";
    this.sessionMenu = null;
    this.actionError = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        const args = agent === "codex"
          ? [historyScript(), action, session.id]
          : [historyScript(agent), action, agent, session.id, session.cwd ?? ""];
        const result = await exec("node", args, { timeout: 28000 });
        if (result.code !== 0 || JSON.parse(result.stdout).archived !== archived) {
          throw new Error("Could not update archive status");
        }
        session.archived = archived;
        const cacheKey = this.cacheKey(agent);
        this.revisions.set(cacheKey, (this.revisions.get(cacheKey) ?? 0) + 1);
        const current = this.sessions.find(row => row.id === session.id);
        if (current) current.archived = archived;
        if (archived || this.undoSession === session) this.undoSession = archived ? session : null;
        const lastPage = Math.max(0, Math.ceil(this.rows().length / pageSize) - 1);
        this.resetSelection(cx, Math.min(this.page, lastPage));
        if (resume) this.resumeSession(session, cx);
      } catch {
        this.actionError = archived ? "Could not archive this session." : "Could not unarchive this session.";
      } finally {
        this.archivePending = null;
        cx.notify();
      }
    });
  }

  sessionActionMenu(session, t, supportsArchive) {
    const id = `history-actions-${session.id}`;
    const label = session.archived ? "Unarchive" : "Archive";
    const actions = div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(5)
      .text_color(t.muted).accessibility_label("Session actions").tooltip("Session actions")
      .cursor_pointer().hover(style => style.bg(t.hover))
      .on_click((_event, cx) => {
        if (this.archivePending) return;
        this.actionError = "";
        this.sessionMenu = this.sessionMenu === session ? null : session;
        cx.notify();
      }).child("⋯");
    return Popup.new(`${id}-popup`, actions).flex_none().anchor("bottom_right")
      .when(this.sessionMenu === session, el => el.content(v_flex().id(`${id}-menu`).w(152).p(5)
        .rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md()
        .on_mouse_down_out((_event, cx) => {
          this.sessionMenu = null;
          cx.notify();
        })
        .child(div().id(`${id}-fork`).px(8).py(6).rounded(5).text_size(12).text_color(t.foreground)
          .cursor_pointer().hover(style => style.bg(t.hover))
          .on_click((_event, cx) => this.forkSession(session, cx)).child("Fork in New Tab"))
        .when(supportsArchive, menu => menu.child(div().id(`${id}-archive`).px(8).py(6).rounded(5)
          .text_size(12).text_color(t.foreground).cursor_pointer().hover(style => style.bg(t.hover))
          .on_click((_event, cx) => this.setArchived(session, !session.archived, cx)).child(label)))));
  }

  openTerminal(name, folder, argv, cx) {
    try {
      run("tab.new", { ...(this.target.space ? { space: this.target.space } : {}), folder, name, argv });
      closeOverlay(this.target.overlay);
    } catch (error) {
      this.actionError = String(error);
      cx.notify();
    }
  }

  renderPicker(t) {
    const rows = this.rows();
    const supportsArchive = archiveAgents.has(this.agent?.key);
    const showSessionMenu = !supportsArchive || this.filter !== "archived";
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
    const refreshing = this.loads.has(this.agent?.key);
    const undoSession = this.undoSession;
    const archivePending = this.archivePending;
    const feedback = archivePending ? (archivePending === "archive" ? "Archiving…" : "Unarchiving…")
      : this.actionError || this.refreshError || (undoSession ? `Archived · ${undoSession.title}` : "");
    const viewport = Math.min(pageRows.length, feedback ? visibleRows - 1 : visibleRows) * rowHeight;
    const filterButton = (id, text, selected, onSelect) => div().id(id).px(7).py(3).rounded(5)
      .text_size(11.5).cursor_pointer().text_color(t.muted)
      .when(selected, el => el.bg(t.selected).text_color(t.foreground))
      .hover(el => el.bg(t.hover)).on_click((_event, cx) => {
        if (this.archivePending) return;
        onSelect();
        this.resetSelection(cx);
      }).child(text);
    const pageButton = (text, label, delta) => div().id(`history-page-${delta}`).px(6).py(3).rounded(5)
      .text_size(12).text_color(t.muted).tooltip(label)
      .when(this.page + delta >= 0 && this.page + delta < pageCount, el => el
        .cursor_pointer().text_color(t.foreground).hover(el => el.bg(t.hover))
        .on_click((_event, cx) => {
          if (!this.archivePending) this.resetSelection(cx, this.page + delta);
        })).child(text);
    const refreshButton = div().id("history-refresh").size(24).flex_none().flex().items_center().justify_center()
      .rounded(5).text_color(t.dim).accessibility_label("Refresh sessions")
      .tooltip("Reload the current agent’s sessions")
      .when(refreshing, el => el.child(svg("mods/agent-session-history/refresh.svg").size(14).text_color(t.working).spin(900)))
      .when(!refreshing, el => el.child(svg("mods/agent-session-history/refresh.svg").size(14)))
      .when(!refreshing && !archivePending, el => el.cursor_pointer().hover(style => style.bg(t.hover))
        .on_click((_event, cx) => {
          if (this.loads.has(this.agent.key) || this.archivePending) return;
          this.refreshError = "";
          this.loadAgent(this.agent, cx, false, true);
        }));
    const closeButton = div().id("history-close").size(24).flex_none().flex().items_center().justify_center()
      .rounded(5).text_color(t.dim).accessibility_label("Close").tooltip("Close")
      .cursor_pointer().hover(style => style.bg(t.hover).text_color(t.foreground))
      .on_click(() => { if (!this.archivePending) closeOverlay(this.target.overlay); })
      .child(svg("mods/workspace-chrome/x.svg").size(13));
    return v_flex().id("session-history").track_focus(this.handle).w_full().max_h(478).p(18).gap(8).bg(t.popover)
      .on_key_down((event, cx) => {
        if (event.key === "escape" && (this.pasteOpen || this.sessionMenu)) {
          this.pasteOpen = false;
          this.sessionMenu = null;
          cx.notify();
        } else if (event.key === "escape") {
          if (!this.archivePending) closeOverlay(this.target.overlay);
        } else if (event.key === "enter" && (!this.inline || this.listFailed)) this.choose(undefined, cx);
        else {
          const offset = { up: -1, down: 1, pageup: -visibleRows, pagedown: visibleRows }[event.key];
          if (!offset || !rows.length) return;
          const index = Math.max(0, Math.min(rows.length - 1, start + this.at + offset));
          const page = Math.floor(index / pageSize);
          if (page !== this.page) {
            if (this.archivePending) return;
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
          .child(closeButton)))
      .when(this.inline && !this.listFailed, el => el.child(withInputPaste("history-search", this, this.input,
        h_flex().h(36).w_full().flex_none().px(10).gap(10).items_center().rounded(9).border_1().border_color(t.accent).bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).flex_none().text_color(t.muted))
          .child(Input.new(this.input).flex_1().min_w(0).h_full().text_size(13).text_color(t.foreground)), t, "top_left")))
      .when(Boolean(this.message), el => el.child(div().px(10).py(6).text_size(12).text_color(t.dim).child(this.message)))
      .when(this.inline && !this.message, el => el.child(h_flex().items_center().gap(5).flex_none().px(4)
        .children(this.scopes.map(([key, text, tip]) => filterButton(`history-scope-${key}`, text,
          this.scope === key, () => { this.scope = key; }).tooltip(tip)))
        .when(supportsArchive, el => el.child(h_flex().gap(5).ml(4).pl(8).border_l_1().border_color(t.border)
          .children(filters.map(([key, text]) => filterButton(`history-filter-${key}`, text,
            this.filter === key, () => { this.filter = key; })))))
        .child(div().flex_1())
        .child(div().text_size(11.5).text_color(t.dim).child(`${rows.length} ${rows.length === 1 ? "session" : "sessions"}`))
        .when(pageCount > 1, el => el.child(pageButton("‹", "Previous page", -1))
          .child(div().text_size(11.5).text_color(t.muted).child(`${this.page + 1} / ${pageCount}`))
          .child(pageButton("›", "Next page", 1)))
        .when(this.inline, el => el.child(refreshButton))))
      .when(this.inline && !rows.length && !this.message, el => el.child(div().px(10).py(6).text_size(12)
        .text_color(t.dim).child(!this.sessions.length ? `No ${this.agent.name} sessions found`
          : this.query ? "No matching sessions" : "No sessions in this view")))
      .when(this.inline && rows.length > 0, el => el
        .child(h_flex().flex_none().px(10).gap(10).items_center()
          .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.dim).child("Session"))
          .child(heading("createdAt", "Started")).child(heading("updatedAt", "Last updated"))
          .when(showSessionMenu, el => el.child(div().w(26).flex_none())))
        .child(v_flex().id("history-results").w_full().h(viewport).flex_none()
          .overflow_y_scrollbar().track_scroll(this.scroll)
          .children(pageRows.map((session, index) => h_flex().id(`history-session-${session.id}`).h(rowHeight).flex_none()
            .px(10).gap(10).items_center().rounded(7)
            .when(this.at === index, el => el.bg(t.selected)).hover(el => el.bg(t.hover))
            .child(h_flex().id(`history-open-${session.id}`).flex_1().min_w(0).h_full().items_center().gap(10).cursor_pointer()
              .tooltip(`${session.title}\n${session.cwd}\n${session.id}`)
              .on_click((_event, cx) => {
                if (this.archivePending) return;
                this.at = index;
                this.choose(session, cx);
              })
              .child(v_flex().flex_1().min_w(0).gap(2)
                .child(div().truncate().text_size(13).text_color(t.foreground).child(session.title))
                .child(div().truncate().text_size(11).text_color(t.dim).child(
                  `${archiveAgents.has(this.agent?.key) && session.archived ? "Archived · " : ""}${session.folderAvailable ? "" : "Folder unavailable · "}${session.cwd ?? ""}`)))
              .child(position(localTime(session.createdAt))).child(position(localTime(session.updatedAt), t.muted)))
            .when(showSessionMenu, el => el.child(this.sessionActionMenu(session, t, supportsArchive)))))))
      .when(Boolean(feedback), el => el.child(h_flex().flex_none().h(30).items_center().gap(8).px(6)
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(this.actionError ? t.ansi1 : t.dim)
          .child(feedback))
        .when(!archivePending && Boolean(undoSession), el => el.child(div().id("history-unarchive").px(8).py(5).rounded(5)
          .bg(t.selected).text_size(12).text_color(t.foreground).cursor_pointer().hover(style => style.bg(t.hover))
          .on_click((_event, cx) => this.setArchived(undoSession, false, cx))
          .child("Undo")))))
      .when((!this.inline || this.listFailed) && Boolean(this.agent), el => el.child(div().id("history-native-resume").px(10).py(8)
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
