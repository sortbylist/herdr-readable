import { appHome, notify } from "herdr";
import { runPowerShell } from "./powershell.js";

export async function openInExplorer(path, mode) {
  try {
    const script = `${appHome()}/mods/explorer-menu/open-explorer.ps1`;
    const result = await runPowerShell([
      "-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", script, "-Target", path, "-Mode", mode,
    ], { timeout: 10000 });
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Windows could not open this location.");
  } catch (error) {
    notify({ title: "Could not open Explorer", body: String(error?.message ?? error), level: "error" });
  }
}
