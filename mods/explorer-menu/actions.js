import { appHome, exec, notify } from "herdr";

export async function openInExplorer(path, mode) {
  try {
    const script = `${appHome()}/mods/explorer-menu/open-explorer.ps1`;
    const args = [
      "-ExecutionPolicy", "Bypass", "-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", script, "-Target", path, "-Mode", mode,
    ];
    let result;
    try {
      result = await exec("pwsh.exe", args, { timeout: 10000 });
    } catch {
      result = await exec("powershell.exe", args, { timeout: 10000 });
    }
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Windows could not open this location.");
  } catch (error) {
    notify({ title: "Could not open Explorer", body: String(error), level: "error" });
  }
}
