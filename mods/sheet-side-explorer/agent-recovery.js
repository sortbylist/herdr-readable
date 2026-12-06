import { agents, appHome, exec, machines, notify, panes, run, spaces, window } from "herdr";

const storageKey = "agents.recoveryDisplay";
const localAddress = address => /^t[0-9a-z]+$/.test(address ?? "");
const ready = () => machines().some(machine => !machine.name && machine.layout === "ready");
const supported = new Map([["codex", "codex"], ["claude", "claude"], ["claude-code", "claude"]]);

export class AgentRecovery {
  constructor(cx, persist) {
    this.sessions = [];
    this.opening = new Map();
    this.cleanupAttempted = new Set();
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
      try {
        const script = `${appHome()}/mods/sheet-side-explorer/session-snapshot.cjs`;
        const result = await exec("node", [script, JSON.stringify(localSpaces)], { timeout: 15000 });
        if (result.code !== 0) return;
        const { pending, open, runtime } = JSON.parse(result.stdout);
        if (this.runtime !== runtime) {
          this.runtime = runtime;
          this.cleanupDeadline = Date.now() + 45000;
          this.cleanupAttempted.clear();
        }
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
        await this.cleanReplacementPanes(cx, script);
      } catch {} finally {
        this.scanning = false;
      }
    });
  }

  async cleanReplacementPanes(cx, script) {
    for (const session of this.sessions) {
      if (!ready() || Date.now() >= this.cleanupDeadline) return;
      if (!session.replacement || this.cleanupAttempted.has(session.replacement)) continue;
      const target = () => panes().find(pane => pane.terminal === session.terminal && pane.tab === session.tab &&
        !pane.status && pane.program?.shell);
      const pane = target();
      if (!pane) continue;
      const topology = () => {
        const space = spaces().find(space => !space.machine && space.id === session.space);
        const tab = space?.tabs.find(tab => tab.id === pane.tab);
        return tab && { tab, onlyTab: space.tabs.length === 1 };
      };
      const check = async () => {
        const result = await exec("node", [script, "--check-shell", session.terminal, session.replacement], { timeout: 15000 });
        return result.code === 0 ? JSON.parse(result.stdout).shell : "waiting";
      };
      let shell = await check();
      if (shell === "waiting") continue;
      this.cleanupAttempted.add(session.replacement);
      if (shell !== "empty" || !ready() || Date.now() >= this.cleanupDeadline || target()?.pane !== pane.pane) continue;

      let current = topology();
      if (current?.onlyTab && current.tab.panes === 1) {
        run("tab.new", { space: session.space, focus: false });
        for (let attempt = 0; attempt < 30 && ready() && topology()?.onlyTab; attempt++) await cx.sleep(100);
        shell = await check();
        current = topology();
      }
      if (!current || shell !== "empty" || !ready() || Date.now() >= this.cleanupDeadline || target()?.pane !== pane.pane) continue;
      if (current.tab.panes > 1) run("pane.close", { pane: pane.pane });
      else if (!current.onlyTab) run("tab.close", { id: pane.tab });
      else continue;
      for (let attempt = 0; attempt < 30 && ready() &&
        panes().some(current => current.pane === pane.pane); attempt++) await cx.sleep(100);
    }
  }

  entries() {
    if (!this.sessions.length || !ready()) return [];
    const locations = new Map(spaces().filter(space => !space.machine).map(space => [space.id, space]));
    return this.sessions.flatMap(session => {
      const space = locations.get(session.space);
      if (!space) return [];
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
        resume: session, resumeName,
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
      this.lastModel = null;
      cx.notify();
    });
  }
}

export const titleFor = agent => (agent.title ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+\s*/u, "").trim() || agent.program.name;
