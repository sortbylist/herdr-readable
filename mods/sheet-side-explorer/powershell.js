import { exec } from "herdr";

// PowerShell 7 when installed; Windows PowerShell runs scripts only with a process-scoped bypass.
export async function runPowerShell(args, options) {
  const flags = ["-ExecutionPolicy", "Bypass", ...args];
  try {
    return await exec("pwsh.exe", flags, options);
  } catch {
    return await exec("powershell.exe", flags, options);
  }
}
