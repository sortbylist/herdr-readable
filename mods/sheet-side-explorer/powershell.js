import { exec } from "herdr";

// PowerShell 7 only. Windows PowerShell 5.1 is not supported.
const MISSING = "PowerShell 7 is missing: pwsh.exe is not on PATH. See the README for the install command.";
const MISSING_PWSH = /(?:cannot start\s+pwsh|ENOENT|program not found|not recognized|cannot find the file)/i;

export const runPowerShell = (args, options) =>
  exec("pwsh.exe", ["-ExecutionPolicy", "Bypass", ...args], options)
    .catch(error => {
      const text = String(error?.message ?? error);
      throw new Error(/pwsh/i.test(text) && MISSING_PWSH.test(text) ? MISSING : text);
    });
