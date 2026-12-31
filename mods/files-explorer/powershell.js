import { appHome, exec } from "herdr";

// PowerShell 7 only. A missing pwsh.exe is the one failure worth spelling out.
const MISSING = "PowerShell 7 is missing: pwsh.exe is not on PATH. See the README for the install command.";
const MISSING_PWSH = /(?:cannot start\s+pwsh|ENOENT|program not found|not recognized|cannot find the file)/i;

export const powerShellError = error => {
  const text = String(error?.message ?? error);
  return /pwsh/i.test(text) && MISSING_PWSH.test(text) ? MISSING : text;
};

export const execPS = (args, options) =>
  exec("pwsh.exe", args, options).catch(error => { throw new Error(powerShellError(error)); });

// PowerShell reads curly single quotes as quotes too, so they're doubled like '.
const quote = text => `'${text.replace(/['‘’‚‛]/g, "$&$&")}'`;

// Listing a folder on Windows. Links keep directory attributes even when dangling, so
// their target is checked; other reparse points (OneDrive's folders) have no LinkType and
// are folders. Target is one string on PowerShell 7 and an array on Windows PowerShell,
// so it is wrapped before indexing: without that, PowerShell 7 yields the first character.
const LIST = path => `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; link=[bool]$_.LinkType; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), @($_.Target)[0])))))) } }) | ConvertTo-Json -Compress } ${quote(path)}`;

export async function listWindows(path, on) {
  if (!on) {
    const script = `${appHome()}/mods/files-explorer/list-directory.cjs`;
    const result = await exec("node", [script, path]).catch(error => {
      if (!/cannot start node(?:\.exe)?: program not found|spawn node(?:\.exe)? ENOENT/i.test(String(error))) throw error;
      return null;
    });
    if (result) {
      if (result.code !== 0) throw new Error(result.stderr || "Cannot list this folder");
      return JSON.parse(result.stdout);
    }
  }
  const result = await execPS(["-NoProfile", "-NonInteractive", "-Command", LIST(path)], { on });
  if (result.code !== 0) throw new Error(result.stderr || "Cannot list this folder");
  const parsed = JSON.parse(result.stdout || "[]");
  return Array.isArray(parsed) ? parsed : [parsed];
}
