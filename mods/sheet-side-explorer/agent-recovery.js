import { agents, appHome, exec, machines, notify, panes, run, setShared, shared, spaces, window } from "herdr";

const storageKey = "agents.recoveryDisplay";
const RECOVERY_VIEW = "herdr-readable.terminal-recovery";
const localAddress = address => /^t[0-9a-z]+$/.test(address ?? "");
const ready = () => machines().some(machine => !machine.name && machine.layout === "ready");
const supported = new Map([["codex", "codex"], ["claude", "claude"], ["claude-code", "claude"]]);

export class AgentRecovery {
  constructor(cx, persist) {
    this.sessions = [];
    this.opening = new Map();
    this.cleanupTabs = new Map();
    this.display = {};
    if (!persist) return;
    try { this.display = JSON.parse(localStorage.getItem(storageKey) ?? "{}") ?? {}; } catch {}
    this.lastDisplay = JSON.stringify(this.display);
    cx.timer.every(500, cx => this.sync(cx));
  }

  sync(cx) {
    if (window()?.platform !== "windows" || !ready()) return;
    const peers = panes().filter(pane => localAddress(pane.terminal));
    const addresses = new Set(peers.map(pane => pane.terminal));
    const displayed = new Set([...addresses, ...this.sessions.map(session => session.terminal)]);
    for (const request of this.opening.values()) displayed.add(request.session.terminal);
    if (this.scanned) {
      for (const address of Object.keys(this.display)) {
        if (!displayed.has(address)) delete this.display[address];
      }
    }
    for (const agent of agents()) {
      const kind = supported.get(agent.app ?? agent.program?.key);
      if (!kind || !addresses.has(agent.address)) continue;
      const { title, status, pinned, since, seq, program } = agent;
      this.display[agent.address] = { kind, title, status, pinned, since, seq, program };
    }
    const display = JSON.stringify(this.display);
    if (display !== this.lastDisplay) {
      localStorage.setItem(storageKey, display);
      this.lastDisplay = display;
    }

    const localSpaces = spaces().filter(space => !space.machine).map(space => ({
      id: space.id, tabs: space.tabs.map(tab => ({ id: tab.id, index: tab.index, name: tab.named ? tab.name : null })),
    }));
    const model = JSON.stringify([localSpaces, peers.map(pane => [pane.terminal, pane.tab, pane.app, Boolean(pane.status)])]);
    if (!this.scanning && (model !== this.lastModel || Date.now() >= this.nextScan)) {
      this.lastModel = model;
      this.refresh(cx, localSpaces);
    }
  }

  refresh(cx, localSpaces) {
    if (this.scanning || !ready()) return;
    this.scanning = true;
    this.nextScan = Date.now() + 8000;
    cx.spawn(async cx => {
      let view = shared(RECOVERY_VIEW);
      try {
        const script = `${appHome()}/mods/sheet-side-explorer/session-snapshot.cjs`;
        const result = await exec("node", [script, JSON.stringify(localSpaces)], { timeout: 15000 });
        if (result.code !== 0) return;
        const { pending, open, runtime } = JSON.parse(result.stdout);
        if (this.runtime !== runtime) {
          this.runtime = runtime;
          this.cleanupTabs.clear();
        }
        const changed = result.stdout !== this.lastResult;
        if (changed) {
          const opened = new Set(open.map(({ key }) => key));
          this.sessions = pending.filter(session => !opened.has(session.key));
          this.lastResult = result.stdout;
        }
        const visible = new Set(agents().map(agent => agent.address));
        for (const { key, terminal } of open) {
          const request = this.opening.get(key);
          if (!request) continue;
          if (request.terminal !== terminal && request.pinned) run("terminal.pin", { terminal, pinned: true });
          request.terminal = terminal;
          if (visible.has(terminal)) this.opening.delete(key);
        }
        this.scanned = true;
        if (changed) cx.notify();
        const affected = new Set(this.sessions.filter(session => session.rebuilt).map(session => session.space));
        view = shared(RECOVERY_VIEW);
        if (view && affected.size) setShared(RECOVERY_VIEW, { request: view.request, spaces: [...affected] });
        await this.cleanReplacementPanes(cx, script, affected);
      } catch {} finally {
        const current = shared(RECOVERY_VIEW);
        if (view && current?.request === view.request && current.spaces?.length !== 0) {
          if (shared("layout") === "herdr-readable") {
            run("layout.show", { id: "main" });
            run("layout.hide", { id: "terminal-recovery" });
          }
          setShared(RECOVERY_VIEW, { request: view.request, spaces: [] });
        }
        this.scanning = false;
      }
    });
  }

  async cleanReplacementPanes(cx, script, affected) {
    const localSpaces = spaces().filter(space => !space.machine && affected.has(space.id));
    if (!ready() || !localSpaces.length) return;
    const tabs = new Set(localSpaces.flatMap(space => space.tabs.map(tab => tab.id)));
    const candidates = panes().filter(pane => tabs.has(pane.tab) && localAddress(pane.terminal) && !pane.app && !pane.status);
    if (!candidates.length) return;
    const result = await exec("node", [script, "--rebuilt-shells", this.runtime,
      candidates.map(pane => pane.terminal).join(",")], { timeout: 15000 });
    if (result.code !== 0 || !ready()) return;
    const rebuilt = new Set(JSON.parse(result.stdout));
    const targets = new Map(candidates.filter(pane => rebuilt.has(pane.terminal)).map(pane => [pane.pane, pane.terminal]));
    const closing = new Set();

    for (const space of localSpaces) {
      const current = () => spaces().find(current => !current.machine && current.id === space.id);
      const matches = pane => targets.get(pane.pane) === pane.terminal && localAddress(pane.terminal) && !pane.app && !pane.status;
      const oldTabs = new Set(space.tabs.map(tab => tab.id));
      if (!ready() || !current() || !panes().some(pane => oldTabs.has(pane.tab) && matches(pane))) continue;
      let starting = this.cleanupTabs.get(space.id);
      const replacement = () => {
        const terminalTabs = new Set(panes().filter(pane => localAddress(pane.terminal)).map(pane => pane.tab));
        return current()?.tabs.find(tab => !starting.has(tab.id) && terminalTabs.has(tab.id));
      };
      if (!starting) {
        starting = new Set(current().tabs.map(tab => tab.id));
        run("tab.new", { space: space.id, ...(space.folder ? { folder: space.folder } : {}), focus: false });
        this.cleanupTabs.set(space.id, starting);
      }
      for (let attempt = 0; attempt < 30 && ready() && current() && !replacement(); attempt++) await cx.sleep(100);
      const keeper = replacement();
      if (!keeper || !ready()) continue;
      for (const tab of current().tabs) {
        if (!oldTabs.has(tab.id) || tab.id === keeper.id) continue;
        const peers = panes().filter(pane => pane.tab === tab.id);
        const oldPanes = peers.filter(matches);
        if (!oldPanes.length) continue;
        for (const pane of oldPanes) closing.add(pane.pane);
        if (oldPanes.length === tab.panes) run("tab.close", { id: tab.id, confirmed: true });
        else for (const pane of oldPanes) run("pane.close", { pane: pane.pane });
      }
    }
    for (let attempt = 0; attempt < 30 && ready() && panes().some(pane => closing.has(pane.pane)); attempt++) await cx.sleep(100);
  }

  entries(live = agents()) {
    if ((!this.sessions.length && !this.opening.size) || !ready()) return [];
    const locations = new Map(spaces().filter(space => !space.machine).map(space => [space.id, space]));
    const sessions = new Map(this.sessions.map(session => [session.key, session]));
    for (const [key, request] of this.opening) sessions.set(key, request.session);
    return [...sessions.values()].flatMap(session => {
      const space = locations.get(session.space);
      if (!space) return [];
      const request = this.opening.get(session.key);
      if (request) {
        if (request.terminal) {
          if (live.some(agent => agent.address === request.terminal)) return [];
        } else {
          const sameName = [...this.opening.values()].filter(other => other.session.space === space.id && other.name === request.name);
          if (sameName.length === 1 && live.some(agent => agent.space === space.id && !request.tabs.has(agent.tab)
            && agent.tab_name === request.name && supported.get(agent.app ?? agent.program?.key) === session.agent)) return [];
        }
      }
      const tab = space.tabs.find(tab => tab.id === session.tab);
      const saved = this.display[session.terminal];
      const display = saved?.kind === session.agent ? saved : {};
      const name = session.agent === "codex" ? "Codex" : "Claude Code";
      const resumeName = tab?.named ? tab.name : session.tabName ?? null;
      return [{
        address: `resume:${session.key}`, space: space.id, space_name: space.name, tab: session.tab,
        tab_name: resumeName ?? "", tab_index: tab?.index ?? session.tabIndex ?? 0, title: display.title || session.title || name,
        status: display.status ?? session.status ?? "idle", since: display.since ?? session.since,
        pinned: display.pinned ?? session.pinned ?? false, seq: display.seq ?? 0,
        program: display.program ?? { name },
        resume: session, resumeName, resuming: Boolean(request),
      }];
    });
  }

  open(agent, cx) {
    const session = agent.resume;
    if (!session.folderAvailable) {
      notify({ level: "warning", title: "The original working folder is unavailable", body: session.folder });
      return;
    }
    if (!this.entries().some(entry => entry.resume.key === session.key) || this.opening.has(session.key)) return;
    const space = spaces().find(space => space.id === agent.space);
    if (!space) return;
    const request = { session, pinned: agent.pinned, name: agent.resumeName ?? titleFor(agent),
      tabs: new Set(space.tabs.map(tab => tab.id)) };
    this.opening.set(session.key, request);
    try {
      run("tab.new", { space: agent.space, name: request.name, folder: session.folder, argv: session.argv });
    } catch (error) {
      this.opening.delete(session.key);
      notify({ level: "error", title: "Could not resume the conversation", body: error.message });
      return;
    }
    cx.notify();
    cx.timer.after(15000, cx => {
      if (this.opening.get(session.key) !== request) return;
      this.opening.delete(session.key);
      this.lastModel = null;
      cx.notify();
    });
  }
}

export const titleFor = agent => (agent.title ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+\s*/u, "").trim() || agent.program.name;
