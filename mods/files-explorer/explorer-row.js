import { openOverlay, window } from "herdr";

const windowsPath = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i;

export function displayPath(path, machine) {
  const windows = windowsPath.test(path) && (!machine || !path.startsWith("//"));
  const separator = windows ? "\\" : "/";
  const parts = path.split(windows ? /[\\/]+/ : /\/+/);
  const unc = windows && /^[\\/]{2}/.test(path);
  const root = unc ? 3 : windows ? 1 : 0;
  const normalized = parts.slice(0, root);
  for (const part of parts.slice(root)) {
    if (!part || part === ".") continue;
    if (part === ".." && normalized.length > root) normalized.pop();
    else if (part !== "..") normalized.push(part);
  }
  const prefix = unc || !windows && path.startsWith("/") ? separator : "";
  return prefix + normalized.join(separator) + (windows && !unc && normalized.length === 1 ? separator : "");
}

export function explorerMenu(target, mode, machine) {
  const path = displayPath(target, machine);
  const explorer = !machine && window()?.platform === "windows" && windowsPath.test(path);
  const name = path.slice(path.lastIndexOf(windowsPath.test(path) ? "\\" : "/") + 1);
  openOverlay({ mod: "explorer-menu", kind: "popup", width: 216, height: explorer ? 105 : 74,
    props: { path, name, mode, explorer } });
}
