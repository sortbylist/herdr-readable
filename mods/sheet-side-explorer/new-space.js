import { div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { appHome, closeOverlay, exec, focused, home, notify, openOverlay, pickFolder, run, settings, spaces, window } from "herdr";
import { runPowerShell } from "./powershell.js";

export function folderName(folder) {
  return folder.replace(/[/\\]+$/, "").split(/[/\\]/).at(-1) || folder;
}

function createSpace(folder, machine) {
  run("space.new", { folder, machine: machine ?? "", name: folderName(folder) });
}

export function chooseSpaceFolder(cx, machine = spaces().find(space => space.active)?.machine) {
  machine = machine || null;
  const active = spaces().find(space => space.active);
  const wsl = settings().wsl;
  const sameMachine = (active?.machine ?? null) === machine;
  const initial = (sameMachine && (focused()?.cwd || active?.folder)) || (!machine && !wsl ? home() : "");
  if (machine || wsl) {
    openOverlay({ mod: "sheet-side-explorer", kind: "dialog", width: 480, props: { part: "new-space", machine, initial } });
    return;
  }
  cx.spawn(async () => {
    try {
      const platform = window()?.platform;
      let folder;
      if (platform === "windows") {
        const script = `${appHome()}/mods/sheet-side-explorer/pick-space-folder.ps1`;
        const result = await runPowerShell([
          "-NoLogo", "-NoProfile", "-STA", "-File", script, "-InitialFolder", initial,
        ], { timeout: 300000 });
        if (result.code !== 0) throw new Error(result.stderr.trim() || "Windows could not open the folder picker.");
        folder = result.stdout;
      } else if (platform === "macos") {
        const script = `on run argv
          set startFolder to POSIX file (item 1 of argv) as alias
          set chosenFolder to choose folder with prompt "Choose the starting folder for the new Space" default location startFolder
          return POSIX path of chosenFolder
        end run`;
        const result = await exec("osascript", ["-e", script, initial], { timeout: 300000 });
        if (result.code !== 0 && !result.stderr.includes("(-128)")) throw new Error(result.stderr.trim());
        if (result.code === 0) folder = result.stdout.replace(/\r?\n$/, "");
      } else {
        folder = await pickFolder({ prompt: "Choose the starting folder for the new Space" });
      }
      if (folder) createSpace(folder, machine);
    } catch (error) {
      notify({ level: "error", title: "Could not choose a Space folder", body: String(error) });
    }
  });
}

export class SpaceFolderPrompt {
  constructor(options) {
    this.options = options;
    this.input = InputState.new({ value: options.initial, placeholder: "Absolute folder path" });
    this.input.on("submit", () => this.submit());
    this.input.focus();
  }

  submit() {
    const folder = this.input.value().trim();
    if (!/^(?:\/|\\\\|[A-Za-z]:[/\\])/.test(folder)) {
      notify({ level: "warning", title: "Enter an absolute folder path" });
      return;
    }
    closeOverlay(this.options.overlay);
    createSpace(folder, this.options.machine);
  }

  render(t) {
    const button = (label, click) => div().id(`new-space-${label}`).px(10).py(6).rounded(6)
      .bg(t.input).hover(s => s.bg(t.selected)).cursor_pointer().on_click(click).child(label);
    return v_flex().w_full().p(16).gap(10).text_color(t.foreground).bg(t.popover)
      .child(div().font_semibold().child("New Space"))
      .child(Input.new(this.input).w_full().h(34).px(8).border_1().border_color(t.border).rounded(6))
      .child(h_flex().gap(8).justify_end()
        .child(button("Cancel", () => closeOverlay(this.options.overlay)))
        .child(button("Create Space", () => this.submit())));
  }
}
