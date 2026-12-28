import { appHome, exec, notify } from "herdr";

export async function openInExplorer(path, mode) {
  try {
    const script = `${appHome()}/mods/explorer-menu/open-explorer.ps1`;
    const args = [
      "-ExecutionPolicy", "Bypass", "-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", script, "-Target", path, "-Mode", mode,
    ];
    const result = await exec("pwsh.exe", args, { timeout: 10000 });
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Windows could not open this location.");
  } catch (error) {
    const text = String(error?.message ?? error);
    notify({ title: "Could not open Explorer", body: /pwsh/i.test(text) ? "PowerShell 7 is missing: pwsh.exe is not on PATH." : text, level: "error" });
  }
}
