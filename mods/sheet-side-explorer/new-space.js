import { div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { closeOverlay, notify, openOverlay, pickFolder, run, settings, spaces } from "herdr";

export function folderName(folder) {
  return folder.replace(/[/\\]+$/, "").split(/[/\\]/).at(-1) || folder;
}

function createSpace(folder, machine) {
  run("space.new", { folder, machine: machine ?? "", name: folderName(folder) });
}

// A Space on this machine: the system's folder picker, which opens where it was last
// used. A Space on another machine (or on WSL) has a path the picker cannot reach, so
// that one is typed out.
export function chooseSpaceFolder(machine = spaces().find(space => space.active)?.machine) {
  machine = machine || null;
  if (machine || settings().wsl) {
    openOverlay({ mod: "sheet-side-explorer", kind: "dialog", width: 480, props: { part: "new-space", machine, initial: "" } });
    return;
  }
  pickFolder({ prompt: "Create Space" })
    .then(folder => { if (folder) createSpace(folder, machine); })
    .catch(error => notify({ level: "error", title: "Could not choose a Space folder", body: String(error?.message ?? error) }));
}

export class SpaceFolderPrompt {
  constructor(options) {
    this.options = options;
    this.input = InputState.new({ placeholder: "Absolute folder path", value: options.initial });
    this.input.on("change", (_event, cx) => cx.notify());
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
      .text_color(t.foreground).hover(s => s.bg(t.selected)).cursor_pointer().on_click(click);
    return v_flex().id("new-space").w_full().min_w(0).p(16).gap(10).text_color(t.foreground).bg(t.popover)
      .child(div().text_size(16).font_semibold().child("New Space"))
      .child(Input.new(this.input).flex_1().min_w(0).h(34).px(9).rounded(6).border_1().border_color(t.border).bg(t.input))
      .child(h_flex().gap(8).items_center()
        .child(button("Cancel", () => closeOverlay(this.options.overlay)).bg(t.input).child("Cancel"))
        .child(div().flex_1())
        .child(button("Create Space", () => this.submit()).bg(t.accent).text_color(t.accent_foreground).child("Create Space")));
  }
}
