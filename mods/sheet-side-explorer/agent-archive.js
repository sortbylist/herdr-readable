import { agents, appHome, exec, machines, notify, panes, run, setShared, shared, terminals, window } from "herdr";

const idle = state => state === "idle" || state === "done";
const pendingKey = address => `readable.archive.${address}`;
const stateKey = "readable.archive.sessions";
// 结构升级时递增版本号，避免热重载后沿用旧版共享缓存。
const stateVersion = 2;
// 标签菜单关闭后它自己的任务会被取消，归档请求交给常驻的 Agents 列表处理。
const requestKey = "readable.archive.requests";
const codexScript = () => `${appHome()}/mods/agent-session-history/codex-history.cjs`;
const localScript = () => `${appHome()}/mods/agent-session-history/local-history.cjs`;
const terminalKey = terminal => [terminal.address, terminal.created_ms ?? null, terminal.pid ?? null].join(":");
const localReady = () => machines().some(machine => !machine.name && machine.layout === "ready");
const forkKinds = new Map([["codex", "codex"], ["claude", "claude"], ["claude-code", "claude"], ["pi", "pi"]]);
const archiveKinds = new Set(["codex", "claude"]);
const labels = { codex: "Codex", claude: "Claude Code", pi: "Pi" };
const FORK_PREFIX = "↳ ";
const forkKind = agent => forkKinds.get(agent?.app ?? agent?.program?.key) ?? null;
const archiveKind = agent => {
  const kind = forkKind(agent);
  return kind && archiveKinds.has(kind) ? kind : null;
};

function forkTabName(title, fallback = "Session") {
  const base = (title ?? "")
    .replace(/^↳\s+/, "")
    .replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "")
    .trim();
  return `${FORK_PREFIX}${base || fallback}`;
}

function forkArgv(kind, target) {
  if (kind === "codex") {
    if (target.customCodexHome && target.codexHome && target.launcher) {
      return ["pwsh.exe", "-NoLogo", "-NoProfile", "-File", target.launcher,
        "-Agent", "codex", "-RecoveryCodexHome", target.codexHome, "fork", target.session];
    }
    return ["codex", "--no-daemon", "fork", target.session];
  }
  if (kind === "pi") return ["pi", "--fork", target.session];
  return ["claude", "--resume", target.session, "--fork-session"];
}

function records(key) {
  const value = shared(key);
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function agentKey(agent) {
  const terminal = terminals().find(candidate => candidate.address === agent.address);
  return terminal ? [terminalKey(terminal), agent.pane, agent.since ?? ""].join("|") : null;
}

function stateFor(agent) {
  const key = agentKey(agent);
  const state = key ? records(stateKey)[key] : null;
  if (state?.v !== stateVersion) return null;
  if (state.state === "preparing" && Date.now() - (state.at ?? 0) > 15000) return null;
  if (state.state === "failed" && Date.now() - (state.at ?? 0) > 10000) return null;
  return state.pane === agent.pane ? state : null;
}

function forkTargetFor(state) {
  if (!state) return null;
  if (state.forkTarget) return state.forkTarget;
  if (state.state === "bound" && state.session) {
    return {
      session: state.session, cwd: state.cwd,
      codexHome: state.codexHome, customCodexHome: Boolean(state.customCodexHome),
      launcher: state.launcher,
    };
  }
  return null;
}

function saveState(key, value) {
  const live = new Set(terminals().map(terminalKey));
  const next = {};
  for (const [candidate, entry] of Object.entries(records(stateKey))) {
    if (candidate !== key && live.has(entry.terminal)) next[candidate] = entry;
  }
  if (value) next[key] = value;
  setShared(stateKey, next);
}

function saveRequest(key, value) {
  const next = { ...records(requestKey) };
  if (value) next[key] = value;
  else delete next[key];
  setShared(requestKey, next);
}

export function canArchive(agent) {
  if (window()?.platform !== "windows" || !archiveKind(agent) || agent.resume ||
      !agent.pane || !/^t[0-9a-z]+$/.test(agent.address) || !idle(agent.status) ||
      shared(pendingKey(agent.address)) > Date.now() || !localReady()) return false;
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

export function archiveReady(agent) {
  return canArchive(agent) && stateFor(agent)?.state === "bound";
}

export function canFork(agent) {
  return window()?.platform === "windows" && Boolean(forkKind(agent)) && !agent.resume &&
    Boolean(agent.pane) && /^t[0-9a-z]+$/.test(agent.address) && idle(agent.status) &&
    !(shared(pendingKey(agent.address)) > Date.now()) && localReady();
}

export function forkReady(agent) {
  return canFork(agent) && Boolean(forkTargetFor(stateFor(agent)));
}

export function forkAmbiguous(agent) {
  const state = stateFor(agent);
  return canFork(agent) && state?.state === "ambiguous" && !forkTargetFor(state);
}

export function prepareArchive(agent, cx) {
  if ((!canArchive(agent) && !canFork(agent)) || Object.values(records(stateKey)).some(state =>
    state.v === stateVersion && state.state === "preparing" && Date.now() - (state.at ?? 0) <= 15000)) return false;
  const terminal = terminals().find(candidate => candidate.address === agent.address);
  const key = agentKey(agent);
  const kind = forkKind(agent);
  if (!terminal || !key || !kind || stateFor(agent)) return false;
  const base = { v: stateVersion, terminal: terminalKey(terminal), pane: agent.pane, since: agent.since, at: Date.now() };
  saveState(key, { ...base, state: "preparing" });
  cx.spawn(async cx => {
    let next = { ...base, state: "failed" };
    try {
      const result = kind === "codex"
        ? await exec("node", [codexScript(), "terminal-session", agent.address], { timeout: 10000 })
        : await exec("node", [localScript(), "terminal-session", kind, JSON.stringify({
          argv: terminal.argv ?? [], cwd: terminal.cwd, address: terminal.address,
          created: terminal.created_ms, pid: terminal.pid,
        })], { timeout: 10000 });
      if (result.code !== 0) throw new Error("Session lookup failed");
      const session = JSON.parse(result.stdout);
      if (session.state === "bound") {
        const target = {
          session: session.session, cwd: session.cwd,
          codexHome: session.codexHome, customCodexHome: Boolean(session.customCodexHome),
          launcher: session.launcher,
        };
        next = { ...base, state: "bound", kind, ...target, forkTarget: target };
      } else if (session.state === "ambiguous") {
        const candidates = Array.isArray(session.candidates) ? session.candidates : [];
        // 复用 session-snapshot.ps1 的多锁排序规则：最新锁唯一时允许 Fork，否则不猜测。
        const newest = candidates.length >= 2 && candidates[0].lockCreated &&
          candidates[0].lockCreated !== candidates[1].lockCreated
          ? {
            session: candidates[0].session, cwd: candidates[0].cwd,
            codexHome: candidates[0].codexHome, customCodexHome: Boolean(candidates[0].customCodexHome),
            launcher: candidates[0].launcher,
          }
          : null;
        next = { ...base, state: "ambiguous", kind, forkTarget: newest };
      }
    } catch {}
    const current = agents().find(member => member.address === agent.address && member.pane === agent.pane);
    if (!current || agentKey(current) !== key) saveState(key, null);
    else saveState(key, next);
    cx.notify();
  });
  return true;
}

export function tabArchiveTarget(tab) {
  const members = panes().filter(pane => pane.tab === tab);
  if (members.length !== 1) return null;
  const agent = agents().find(agent => agent.address === members[0].terminal);
  return archiveReady(agent) ? agent : null;
}

export function tabForkTarget(tab) {
  const members = panes().filter(pane => pane.tab === tab);
  if (members.length !== 1) return null;
  const agent = agents().find(agent => agent.address === members[0].terminal);
  return forkReady(agent) || forkAmbiguous(agent) ? agent : null;
}

export function startFork(agent, title) {
  const state = stateFor(agent);
  const pane = panes().find(current => current.pane === agent.pane && current.terminal === agent.address);
  if (!canFork(agent) || !pane) return false;
  const target = forkTargetFor(state);
  if (state?.state === "ambiguous" && !target) {
    notify({
      level: "warning",
      title: "Could not confirm which session to fork",
      body: "Choose the session from Session History instead.",
    });
    return false;
  }
  const kind = state?.kind ?? forkKind(agent);
  if (!target || !kind) return false;
  const terminal = terminals().find(candidate => candidate.address === agent.address);
  const folder = target.cwd || terminal?.cwd;
  const tabTitle = agent.tab_name && agent.tab_name !== agent.program?.name && !/^\d+$/.test(agent.tab_name)
    ? agent.tab_name
    : agent.title || agent.tab_name || agent.program?.name || labels[kind];
  const name = forkTabName(title || tabTitle, labels[kind]);
  try {
    run("tab.new", {
      ...(agent.space ? { space: agent.space } : {}),
      ...(folder ? { folder } : {}),
      name,
      argv: forkArgv(kind, target),
    });
    return true;
  } catch (error) {
    notify({
      level: "error",
      title: `Could not fork ${labels[kind]} session`,
      body: error?.message ?? String(error),
    });
    return false;
  }
}

export function startArchive(agent) {
  const state = stateFor(agent);
  const pane = panes().find(current => current.pane === agent.pane && current.terminal === agent.address);
  if (!archiveReady(agent) || state?.state !== "bound" || !pane) return false;
  const key = agentKey(agent);
  setShared(pendingKey(agent.address), Date.now() + 45000);
  const single = panes().filter(current => current.tab === pane.tab).length === 1;
  if (single) run("tab.close", { id: pane.tab });
  else run("pane.close", { pane: pane.pane });
  saveRequest(key, {
    address: agent.address, pane: pane.pane, kind: state.kind ?? archiveKind(agent), session: state.session,
    cwd: state.cwd, codexHome: state.codexHome,
    state: "pending", at: Date.now(),
  });
  return true;
}

export function processArchive(cx) {
  const current = Object.entries(records(requestKey));
  if (!current.length) return false;
  const entry = current.find(([, request]) => request.state === "pending" ||
    (request.state === "processing" && Date.now() - request.at > 60000));
  if (!entry) return true;
  const [key, request] = entry;
  const kind = request.kind ?? "codex";
  saveRequest(key, { ...request, state: "processing", at: Date.now() });
  cx.spawn(async cx => {
    try {
      const deadline = Date.now() + 3000;
      for (;;) {
        if (!localReady()) throw new Error("The Core disconnected before Herdr could confirm the close.");
        if (!panes().some(pane => pane.pane === request.pane || pane.terminal === request.address)) break;
        if (Date.now() >= deadline) throw new Error("Herdr could not confirm the terminal was closed.");
        await cx.sleep(100);
      }
      const args = kind === "codex"
        ? [codexScript(), "archive", request.session]
        : [localScript(), "archive", kind, request.session, request.cwd ?? ""];
      if (request.codexHome) args.push(request.codexHome);
      const result = await exec("node", args, { timeout: 28000 });
      if (result.code !== 0 || JSON.parse(result.stdout).archived !== true) throw new Error("Archive failed");
      notify({ level: "success", title: `${labels[kind]} session archived`, body: "Find it under Session History → Archived." });
    } catch {
      notify({
        level: "error", title: "Terminal closed; archive failed",
        body: "Archive the session from Session History → Active.",
      });
    } finally {
      saveRequest(key, null);
      setShared(pendingKey(request.address), null);
      cx.notify();
    }
  });
  return true;
}
