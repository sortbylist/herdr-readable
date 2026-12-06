import { agents, appHome, exec, machines, notify, openOverlay, panes, run, setShared, shared, terminals, window } from "herdr";

const idle = state => state === "idle" || state === "done";
const pendingKey = address => `readable.archive.${address}`;
const script = () => `${appHome()}/mods/agent-session-history/codex-history.cjs`;

export function canArchive(agent) {
  if (window()?.platform !== "windows" || agent?.program?.key !== "codex" || agent.resume ||
      !agent.pane || !/^t[0-9a-z]+$/.test(agent.address) || !idle(agent.status) ||
      shared(pendingKey(agent.address)) > Date.now()) return false;
  const statuses = new Map(agents().map(member => [member.address, member.status]));
  const live = terminals().filter(terminal => terminal.parent && terminal.state === "live");
  const family = new Set([agent.address]);
  for (const parent of family) {
    for (const child of live) {
      if (child.parent !== parent || family.has(child.address)) continue;
      if (!idle(statuses.get(child.address) ?? child.status)) return false;
      family.add(child.address);
    }
  }
  return true;
}

export function tabArchiveTarget(tab) {
  const members = panes().filter(pane => pane.tab === tab);
  if (members.length !== 1) return null;
  const agent = agents().find(agent => agent.address === members[0].terminal);
  return canArchive(agent) ? agent : null;
}

export function startArchive(agent) {
  openOverlay({ mod: "sheet-side-explorer", kind: "window", width: 340,
    key: `readable.archive.${agent.pane}`,
    props: { part: "archive", address: agent.address, pane: agent.pane } });
}

export class ArchiveAction {
  constructor({ address, pane }, dismiss) {
    this.address = address;
    this.pane = pane;
    this.dismiss = dismiss;
    this.state = "binding";
  }

  cancel() {
    this.state = "cancelled";
    this.dismiss();
  }

  target() {
    const agent = agents().find(agent => agent.address === this.address && agent.pane === this.pane);
    if (!canArchive(agent) || !machines().some(machine => !machine.name && machine.layout === "ready")) return null;
    return panes().find(pane => pane.pane === this.pane && pane.terminal === this.address);
  }

  bind(cx) {
    cx.spawn(async cx => {
      try {
        if (!this.target()) throw new Error("The Codex terminal is no longer idle.");
        const result = await exec("node", [script(), "terminal-session", this.address], { timeout: 10000 });
        if (this.state === "cancelled") return;
        if (result.code !== 0) throw new Error("Herdr could not verify the Codex session in this terminal.");
        this.session = JSON.parse(result.stdout);
        if (this.session.state !== "bound") {
          throw new Error(this.session.state === "ambiguous"
            ? "This terminal has several saved conversations. Choose the intended one in Session History."
            : "Herdr could not identify a saved conversation. Try again after Codex saves its first reply.");
        }
        this.close(cx);
      } catch (error) {
        if (this.state === "cancelled") return;
        notify({ level: "error", title: "Could not archive the Codex session", body: error.message });
        this.dismiss();
      }
    });
  }

  close(cx) {
    const pane = this.target();
    if (!pane) {
      notify({ level: "warning", title: "Codex is no longer idle" });
      this.dismiss();
      return;
    }
    this.state = "closing";
    setShared(pendingKey(this.address), Date.now() + 45000);
    cx.notify();
    cx.spawn(async cx => {
      try {
        const single = panes().filter(current => current.tab === pane.tab).length === 1;
        if (single) run("tab.close", { id: pane.tab });
        else run("pane.close", { pane: pane.pane });
        const deadline = Date.now() + 3000;
        for (;;) {
          if (!machines().some(machine => !machine.name && machine.layout === "ready")) {
            throw new Error("The Core disconnected before Herdr could confirm the close.");
          }
          if (!panes().some(current => current.pane === pane.pane || current.terminal === this.address)) break;
          if (Date.now() >= deadline) throw new Error("Herdr could not confirm the terminal was closed.");
          await cx.sleep(100);
        }
        await this.archive(cx);
      } catch (error) {
        notify({ level: "error", title: "Could not complete Close and archive", body: error.message });
        this.dismiss();
      } finally {
        setShared(pendingKey(this.address), null);
      }
    });
  }

  async archive(cx) {
    this.state = "archiving";
    cx.notify();
    try {
      const args = [script(), "archive", this.session.session];
      if (this.session.codexHome) args.push(this.session.codexHome);
      const result = await exec("node", args, { timeout: 28000 });
      if (result.code !== 0 || JSON.parse(result.stdout).archived !== true) throw new Error("Archive failed");
      notify({ level: "success", title: "Codex session archived", body: "Find it under Session History → Archived." });
      this.dismiss();
    } catch {
      this.state = "retry";
      cx.notify();
    }
  }

  retry(cx) {
    if (this.state === "retry") cx.spawn(cx => this.archive(cx));
  }
}
