import { exec } from "herdr";

// PowerShell 7 only. A missing pwsh.exe is the one failure worth spelling out.
const MISSING = "PowerShell 7 is missing: pwsh.exe is not on PATH. See the README for the install command.";

export const powerShellError = error => {
  const text = String(error?.message ?? error);
  return /pwsh/i.test(text) ? MISSING : text;
};

export const execPS = (args, options) =>
  exec("pwsh.exe", args, options).catch(error => { throw new Error(powerShellError(error)); });
