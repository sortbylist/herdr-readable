import { openOverlay, window } from "herdr";

export function canOpenExplorer(path, machine) {
  return !machine && window()?.platform === "windows"
    && typeof path === "string" && /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(path);
}

export function explorerMenu(path, mode) {
  openOverlay({ mod: "explorer-menu", kind: "popup", width: 216, height: 43, props: { path, mode } });
}
