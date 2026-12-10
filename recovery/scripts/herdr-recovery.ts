import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Records which Pi session a Herdr terminal runs, so a Core restart can offer Resume.
const terminal = process.env.HC_TERMINAL_ID;
const core = process.env.HC_SESSION || "default";

export default function (pi) {
  if (!terminal || !/^t[0-9a-z]+$/.test(terminal) || !process.env.LOCALAPPDATA) return;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(core)) return;
  const path = join(process.env.LOCALAPPDATA, "herdr-session-recovery", "checkpoints", core, `${terminal}.json`);
  pi.on("session_start", (_event, ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    if (!file) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({
        terminal, agent: "pi", session: file, file, folder: ctx.cwd, pid: process.pid,
      }));
    } catch {}
  });
}
