import { agents, appHome, exec, machines, notify, panes, run, spaces, window } from "herdr";

const storageKey = "agents.recoveryDisplay";
const localAddress = address => /^t[0-9a-z]+$/.test(address ?? "");
const ready = () => machines().some(machine => !machine.name && machine.layout === "ready");
const supported = new Map([["codex", "codex"], ["claude", "claude"], ["claude-code", "claude"]]);

export class AgentRecovery {
  constructor(cx, persist) {
    this.sessions = [];
    this.opening = new Map();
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
    if (this.scanned) {
      for (const address of Object.keys(this.display)) {
        if (!addresses.has(address)) delete this.display[address];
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

    const model = JSON.stringify(peers.map(pane => [pane.terminal, pane.tab, pane.app, Boolean(pane.status)]));
    if (!this.scanning && (model !== this.lastModel || Date.now() >= this.nextScan)) {
      this.lastModel = model;
      this.refresh(cx);
    }
  }

  refresh(cx) {
    if (this.scanning || !ready()) return;
    this.scanning = true;
    this.nextScan = Date.now() + 8000;
    cx.spawn(async cx => {
      try {
        const script = `${appHome()}/mods/sheet-side-explorer/session-snapshot.cjs`;
        const result = await exec("node", [script], { timeout: 15000 });
        if (result.code !== 0) return;
        const { pending, open } = JSON.parse(result.stdout);
        for (const { key, terminal } of open) {
          const request = this.opening.get(key);
          if (!request) continue;
          this.opening.delete(key);
          if (request.pinned) run("terminal.pin", { terminal, pinned: true });
        }
        this.scanned = true;
        if (result.stdout !== this.lastResult) {
          this.sessions = pending;
          this.lastResult = result.stdout;
          cx.notify();
        }
      } catch {} finally {
        this.scanning = false;
      }
    });
  }

  entries(live) {
    if (!this.sessions.length || !ready()) return [];
    const active = new Set(live.map(agent => agent.address));
    const anchors = new Map(panes().map(pane => [pane.terminal, pane]));
    const locations = new Map(spaces().filter(space => !space.machine)
      .flatMap(space => space.tabs.map(tab => [tab.id, { space, tab }])));
    return this.sessions.flatMap(session => {
      const pane = anchors.get(session.terminal);
      const location = locations.get(pane?.tab);
      if (!location || pane.status || active.has(session.terminal)) return [];
      const { space, tab } = location;
      const saved = this.display[session.terminal];
      const display = saved?.kind === session.agent ? saved : {};
      const name = session.agent === "codex" ? "Codex" : "Claude Code";
      return [{
        address: session.terminal, pane: pane.pane, space: space.id, space_name: space.name, tab: tab.id,
        tab_name: tab.name, tab_index: tab.index, title: display.title || session.title || name,
        status: display.status ?? session.status ?? "idle", since: display.since ?? session.since,
        pinned: display.pinned ?? session.pinned ?? false, seq: display.seq ?? 0,
        program: display.program ?? { name }, resume: session, resumeName: tab.named ? tab.name : null,
      }];
    });
  }

  open(agent, cx) {
    const session = agent.resume;
    if (!session.folderAvailable) {
      notify({ level: "warning", title: "The original working folder is unavailable", body: session.folder });
      return;
    }
    if (!this.entries(agents()).some(entry => entry.resume.key === session.key) || this.opening.has(session.key)) return;
    const request = { pinned: agent.pinned };
    this.opening.set(session.key, request);
    try {
      run("tab.new", { space: agent.space, name: agent.resumeName ?? titleFor(agent), folder: session.folder, argv: session.argv });
    } catch (error) {
      this.opening.delete(session.key);
      notify({ level: "error", title: "Could not resume the conversation", body: error.message });
      return;
    }
    cx.notify();
    cx.timer.after(15000, cx => {
      if (this.opening.get(session.key) !== request) return;
      this.opening.delete(session.key);
      this.refresh(cx);
      cx.notify();
    });
  }
}

export const titleFor = agent => (agent.title ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+\s*/u, "").trim() || agent.program.name;
