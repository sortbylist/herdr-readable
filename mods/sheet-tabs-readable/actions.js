import { div, svg } from "gpui-kit";
import { Button, h_flex, v_flex, Input, InputState, ScrollHandle } from "gpui-base";
import { checking, closeOverlay, hc, nextCommand, notify, openOverlay, panes, run, settings, shared, setShared, spaces, terminalRows, terminals, window } from "herdr";

const MOD = "sheet-tabs-readable";
const STORE = "t3-actions.actions";
const ACTION_CMD_PREFIX = "run-action:";
const PS_PROMPT = /(?:^|[\s)\]])PS(?: [^\r\n]*)?>+$/;
const TIMEOUT_MS = 15000;
const ICONS = new Map([["play", null], ["test", "circle-check"], ["lint", "file-text"], ["configure", "settings"], ["build", "layers"], ["debug", "search"]]);
const PLACES = [["tab", "Tab"], ["right", "Right"], ["down", "Down"]];
const FIELDS = [
  ["name", "Name", "Dev"],
  ["command", "Command", "npm run dev"],
  ["cwd", "Folder (optional)", "Relative to project or absolute"],
];
const ROW_HEIGHT = 30;
const MENU_HEIGHT = 300;
const MENU_WIDTH = 250;
const stopPress = (_event, cx) => cx.stop_propagation();
const localTerminal = /^t[0-9a-z]+$/;

export function rowsToLogicalLines(rows) {
  const lines = [];
  let current = "";
  for (const row of rows ?? []) {
    current += (row.cells ?? []).map(cell => cell.text ?? "").join("");
    if (!row.wrapped) {
      lines.push(current.trimEnd());
      current = "";
    }
  }
  if (current) lines.push(current.trimEnd());
  return lines;
}

async function promptReady(address) {
  const screen = terminalRows(address, 0, 128);
  let lines;
  if (screen) {
    const tail = screen.total > screen.rows.length
      ? terminalRows(address, screen.total - 64, 64) : screen;
    lines = rowsToLogicalLines(tail?.rows);
  } else {
    const result = await hc(["read", "--lines", "0", address]);
    if (result.code !== 0) return false;
    lines = result.stdout.split(/\r?\n/).map(line => line.trimEnd());
  }
  return PS_PROMPT.test(lines.filter(Boolean).at(-1) ?? "");
}

async function submitActionCommand(cx, marker, action) {
  const deadline = Date.now() + TIMEOUT_MS;
  let address;
  const attached = () => panes().some(pane => pane.terminal === address);
  while (Date.now() < deadline) {
    const terminal = terminals().find(item => localTerminal.test(item.address) && item.state === "live" &&
      item.argv?.some(arg => arg.includes(marker)));
    if (address && (!attached() || terminal?.address !== address)) return;
    if (terminal && panes().some(pane => pane.terminal === terminal.address)) {
      address = terminal.address;
      if (await promptReady(address)) {
        if (!attached()) return;
        const result = await hc(["send", "--json", "--", address, action.command]);
        if (result.code !== 0 && attached()) throw new Error((result.stderr || result.stdout || "Cannot send command").trim());
        return;
      }
    }
    await cx.sleep(100);
  }
  notify({ level: "warning", title: "Action timed out", body: `No PowerShell prompt for ${action.name}. The command was not sent.` });
}

export function listenActions(cx) {
  if (checking()) return;
  cx.spawn(async cx => {
    for (;;) {
      const command = await nextCommand();
      if (!command?.startsWith(ACTION_CMD_PREFIX)) continue;
      let request;
      try { request = JSON.parse(command.slice(ACTION_CMD_PREFIX.length)); } catch { continue; }
      if (!request?.source?.space || !request.source.tab || !request.id) continue;
      const action = actionState(actionStore(request.source.space)).list.find(item => item.id === request.id);
      if (action?.command?.trim()) runActionSafely(action, request.source, cx);
    }
  });
}

function runActionSafely(action, source, cx) {
  try {
    runAction(action, source, cx);
  } catch (error) {
    notify({ level: "error", title: "Action failed", body: String(error) });
  }
}
const chromeIcon = name => svg(`mods/workspace-chrome/${name}.svg`).size(14).flex_none();
const glyph = name => ICONS.get(name) ? chromeIcon(ICONS.get(name)) : svg(`mods/${MOD}/action-play.svg`).size(14).flex_none();

function actionStore(space) {
  return `${STORE}.${space}`;
}

function actionState(key) {
  const saved = shared(key);
  return Array.isArray(saved?.list) ? saved : { list: [] };
}

function openActions(actionScreen, source, id, bounds) {
  const menu = actionScreen === "menu";
  const zoom = Number(settings().zoom) || 1;
  openOverlay({ mod: MOD, kind: menu ? "popup" : "dialog", width: menu ? MENU_WIDTH : 465,
    ...(bounds ? { at: { x: bounds.x + bounds.width - MENU_WIDTH * zoom, y: bounds.y + bounds.height + 4 * zoom } } : {}),
    ...(menu ? { height: Math.min(MENU_HEIGHT, actionState(actionStore(source.space)).list.length * ROW_HEIGHT) + 40 } : {}),
    props: { actionScreen, source, ...(id ? { id } : {}) } });
}

function runAction(action, source, cx) {
  const space = spaces().find(candidate => candidate.active);
  if (space?.id !== source.space || !space.tabs.some(tab => tab.active && tab.id === source.tab)) {
    notify({ level: "warning", title: "The active tab changed", body: "Open Actions from the tab where you want to run the command." });
    return;
  }
  const nativeWindows = !space.machine && !settings().wsl && window()?.platform === "windows";
  const override = action.cwd?.trim();
  let folder = override;
  if (!override || !/^(?:\/|\\\\|[A-Za-z]:[/\\])/.test(override)) {
    if (!space.folder) {
      notify({ level: "warning", title: "Space folder unavailable", body: "Enter an absolute folder for this Action." });
      return;
    }
    folder = override ? `${space.folder.replace(/[/\\]+$/, "")}/${override}` : space.folder;
  }
  const marker = `herdr-action-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const argv = nativeWindows
    ? ["pwsh.exe", "-NoLogo", "-NoProfile", "-NoExit", "-ExecutionPolicy", "Bypass", "-Command", `$null = '${marker}'`]
    : ["sh", "-c", action.command];
  run("terminal.open", { argv, name: action.name, place: action.place ?? "tab", ...(folder ? { folder } : {}) });
  const key = actionStore(space.id);
  setShared(key, { ...actionState(key), last: action.id });
  if (nativeWindows) {
    cx.spawn(async cx => {
      try { await submitActionCommand(cx, marker, action); }
      catch (error) { notify({ level: "error", title: "Action failed", body: String(error) }); }
    });
  }
}

function button(t, id, label, click, press = stopPress) {
  return Button.new(id).flex_none().flex().h(28).px(8).gap(5).items_center().justify_center().rounded(6)
    .text_color(t.muted).hover(style => style.bg(t.hover).text_color(t.foreground)).focus(style => style.bg(t.selected))
    .cursor_pointer().tab_stop(true).accessibility_label(label).on_mouse_down("left", press).on_click(click);
}

export function actionControl(view, t, space, tab, compact) {
  const { list, last } = actionState(actionStore(space.id));
  const action = list.find(item => item.id === last) ?? list[0];
  const source = { space: space.id, tab };
  const primary = button(t, "action-primary", action ? `Run ${action.name}` : "Add action",
    (_event, cx) => action ? runActionSafely(action, source, cx) : openActions("edit", source))
    .when(compact, el => el.w(28).px(0))
    .child(action ? glyph(action.icon) : chromeIcon("plus"))
    .when(!compact, el => el.child(div().max_w(80).min_w(0).truncate().child(action?.name ?? "Add action")))
    .tooltip(action ? `Run ${action.name}` : "Add action");
  return h_flex().mr(6).flex_none().items_center().rounded(7).border(1).border_color(t.input).text_size(12)
    .child(primary)
    .when(Boolean(action), el => el.child(div().w(1).h(15).bg(t.input))
      .child(button(t, "actions-menu-open", "Actions", () => {
        const bounds = view.actionMenuBounds;
        view.actionMenuBounds = null;
        openActions("menu", source, undefined, bounds);
      }, (event, cx) => {
        cx.stop_propagation();
        view.actionMenuBounds = event.bounds;
      }).w(23).px(0).tooltip("Actions").child(chromeIcon("chevron-down"))));
}

export class ActionOverlay {
  constructor(options, cx) {
    this.options = options;
    this.store = actionStore(options.source.space);
    this.action = actionState(this.store).list.find(item => item.id === options.id);
    if (options.actionScreen === "edit") {
      this.icon = this.action?.icon ?? "play";
      this.place = this.action?.place ?? "tab";
      this.inputs = FIELDS.map(([key, label, placeholder]) => {
        const input = InputState.new({ placeholder, value: this.action?.[key] ?? "" });
        input.on("change", (_event, cx) => cx.notify());
        input.on("submit", () => this.save());
        return { key, label, input };
      });
      this.inputs[0].input.focus();
    } else {
      this.keys = cx.focus_handle();
      this.keys.focus();
      this.scroll = ScrollHandle.new();
      this.selected = -1;
    }
  }

  close() {
    closeOverlay(this.options.overlay);
  }

  save() {
    const { name, command, cwd } = Object.fromEntries(this.inputs.map(({ key, input }) => [key, input.value().trim()]));
    if (!name || !command) return;
    const state = actionState(this.store);
    const id = this.action?.id ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const action = { id, name, command, icon: this.icon, place: this.place, ...(cwd ? { cwd } : {}) };
    const list = this.action ? state.list.map(item => item.id === id ? action : item) : [...state.list, action];
    setShared(this.store, { ...state, list });
    this.close();
  }

  edit(action) {
    this.close();
    openActions("edit", this.options.source, action?.id);
  }

  menu(t) {
    const { list } = actionState(this.store);
    const pick = action => {
      this.close();
      run(`${MOD}.${ACTION_CMD_PREFIX}${JSON.stringify({ id: action.id, source: this.options.source })}`);
    };
    const item = (id, label, icon, click) => h_flex().id(id).h(ROW_HEIGHT).px(7).gap(7).items_center().flex_none().rounded(5)
      .cursor_pointer().role("button").accessibility_label(label).hover(style => style.bg(t.hover)).on_click(click)
      .child(icon.text_color(t.dim)).child(div().flex_1().min_w(0).truncate().child(label));
    return v_flex().id("actions-menu").p(4).bg(t.popover).text_color(t.foreground).text_size(13).track_focus(this.keys)
      .on_key_down((event, cx) => {
        if (event.key === "escape") this.close();
        else if (event.key === "enter" && this.selected >= 0) {
          const action = list[this.selected];
          if (!action) this.edit();
          else if (event.modifiers?.shift) this.edit(action);
          else pick(action);
        } else if (event.key === "down" || event.key === "up") {
          this.selected = event.key === "down" ? (this.selected + 1) % (list.length + 1)
            : this.selected <= 0 ? list.length : this.selected - 1;
          if (this.selected < list.length) this.scroll.scroll_to_item(this.selected);
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .when(list.length > 0, el => el.child(v_flex().id("actions-list").h(Math.min(MENU_HEIGHT, list.length * ROW_HEIGHT))
        .overflow_y_scrollbar().track_scroll(this.scroll)
        .children(list.map((action, index) => item(`action-${action.id}`, action.name, glyph(action.icon), () => pick(action))
          .when(this.selected === index, row => row.bg(t.selected)).tooltip(`Run ${action.name}`)
          .child(button(t, `edit-${action.id}`, `Edit ${action.name}`, (_event, cx) => {
            cx.stop_propagation();
            this.edit(action);
          }).w(26).h(24).px(0).tooltip(`Edit ${action.name}`).child(chromeIcon("settings")))))))
      .child(item("action-new", "Add action", chromeIcon("plus"), () => this.edit())
        .when(this.selected === list.length, row => row.bg(t.selected)));
  }

  editor(t) {
    const valid = this.inputs.slice(0, 2).every(({ input }) => input.value().trim());
    const choice = (id, label, value, current, change, content) => button(t, id, label, (_event, cx) => {
      change(value);
      cx.notify();
    }).tooltip(label).bg(value === current ? t.selected : t.input).child(content);
    return v_flex().id("action-editor").w_full().min_w(0).p(18).gap(13).bg(t.popover).text_size(13).text_color(t.foreground)
      .child(div().text_size(18).font_semibold().child(this.action ? "Edit action" : "Add action"))
      .children(this.inputs.map(({ label, input }) => v_flex().gap(4)
        .child(div().font_medium().child(label))
        .child(h_flex().h(32).px(9).items_center().rounded(6).border(1).border_color(t.border).bg(t.input)
          .child(Input.new(input).flex_1().min_w(0).h_full().text_color(t.foreground)))))
      .child(h_flex().gap(16)
        .child(v_flex().gap(4).child("Icon")
          .child(h_flex().gap(3).children([...ICONS.keys()].map(icon =>
            choice(`icon-${icon}`, `Icon: ${icon}`, icon, this.icon, value => { this.icon = value; }, glyph(icon)).w(27).px(0)))))
        .child(v_flex().gap(4).child("Run in")
          .child(h_flex().gap(3).children(PLACES.map(([place, label]) =>
            choice(`place-${place}`, `Run in: ${label}`, place, this.place, value => { this.place = value; }, label))))))
      .child(h_flex().gap(8).items_center()
        .when(Boolean(this.action), el => el.child(button(t, "action-delete", "Delete action", () => {
          this.close();
          openActions("confirm", this.options.source, this.action.id);
        }).text_color(t.blocked).child("Delete")))
        .child(div().flex_1())
        .child(button(t, "action-cancel", "Cancel", () => this.close()).bg(t.input).child("Cancel"))
        .child(button(t, "action-save", "Save", () => this.save()).disabled(!valid).bg(valid ? t.accent : t.input)
          .text_color(valid ? t.accent_foreground : t.dim).child("Save")));
  }

  confirm(t) {
    const remove = () => {
      const state = actionState(this.store);
      const id = this.options.id;
      const list = state.list.filter(action => action.id !== id);
      setShared(this.store, { ...state, list, last: state.last === id ? list[0]?.id ?? null : state.last ?? null });
      this.close();
    };
    const cancel = () => this.edit(this.action);
    return v_flex().w_full().p(18).gap(13).bg(t.popover).text_color(t.foreground).track_focus(this.keys)
      .on_key_down((event, cx) => {
        if (event.key !== "escape") return;
        cx.stop_propagation();
        cancel();
      })
      .child(div().font_semibold().text_size(16).child(`Delete ${this.action?.name ?? "action"}?`))
      .child(h_flex().gap(8).justify_end()
        .child(button(t, "action-delete-cancel", "Cancel", cancel).bg(t.input).child("Cancel"))
        .child(button(t, "action-delete-confirm", "Delete", remove).bg(t.input).text_color(t.blocked).child("Delete")));
  }

  render(t) {
    if (this.options.actionScreen === "edit") return this.editor(t);
    if (this.options.actionScreen === "confirm") return this.confirm(t);
    return this.menu(t);
  }
}
