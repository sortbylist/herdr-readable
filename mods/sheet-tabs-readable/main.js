import { View, div, svg, image } from "gpui-kit";
import { Button, h_flex } from "gpui-base";
import { spaces, panes, machines, checking, run, openOverlay, props, theme, window, shared, setShared, layout, settings } from "herdr";
import { ActionOverlay, actionControl, listenActions } from "./actions.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";


// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const FORK_PREFIX = /^↳\s+/;
const TAB_HEIGHT = 35;
const RECOVERY_VIEW = "herdr-readable.terminal-recovery";

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// Black or white text, whichever reads better on a program's background.
function inkOn(hex) {
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map(i => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map(i => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? body?.active ?? null : null;
}

function savedPanels() {
  try {
    const panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {}
  return {};
}

export default class Tabs extends View {
  init(_props, cx) {
    const options = props();
    if (options?.actionScreen) {
      this.actionOverlay = new ActionOverlay(options, cx);
      return;
    }
    listenActions(cx);
    this.pressed = null;
    this.hoveredTab = null;
    this.tabWidths = {};
    // The strip clips its tabs and shifts them itself: a plain scroll area can
    // only jump to a whole tab, so it cannot stop at a pixel offset.
    this.offset = 0;
    this.room = 0;
    this.drag = null;
    this.hot = false;
  }

  savePanel(space, value) {
    const panels = savedPanels();
    if (checking() || panels[space] === value) return;
    localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));
  }

  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    // The commands and a reset can both land before the next paint.
    cx.timer.after(1000, cx => {
      if (this.pending !== pending) return;
      this.pending = null;
      cx.notify();
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
  }

  choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    // Only on a switch from rail, or while hidden: a visible sidebar being dragged narrow is the user's.
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  totalWidth() {
    let total = 0;
    for (const tab of this.tabs ?? []) total += this.tabWidths[tab.id] ?? 0;
    return total;
  }

  // Rounded tab widths add up to a pixel or two more than the row that holds
  // them, which is not a strip anyone can scroll.
  maxOffset() {
    return Math.max(0, this.totalWidth() - this.room - 2);
  }

  // Put a tab back on screen after a switch, a rename or a resize.
  reveal(index) {
    const tabs = this.tabs ?? [];
    if (!this.room || index < 0) return;
    let left = 0;
    for (let i = 0; i < index; i++) left += this.tabWidths[tabs[i]?.id] ?? 0;
    const right = left + (this.tabWidths[tabs[index]?.id] ?? 0);
    if (left < this.offset) this.offset = left;
    else if (right > this.offset + this.room) this.offset = right - this.room;
    this.offset = Math.min(Math.max(this.offset, 0), this.maxOffset());
  }

  thumbWidth() {
    return Math.min(this.room, Math.max(48, this.room * this.room / Math.max(1, this.totalWidth())));
  }

  // Dragging the bar moves the tabs as far as the thumb travels.
  slide(x, cx) {
    const max = this.maxOffset(), span = this.room - this.thumbWidth();
    if (max <= 0 || span <= 0) return;
    this.offset = Math.min(Math.max(this.drag.at + (x - this.drag.x) / settings().zoom * max / span, 0), max);
    cx.notify();
  }

  // Wheel and touchpad scroll the strip by what they report and stop at the
  // first and the last tab, without switching tabs. Windows reports a notch
  // rolled down as a negative delta, macOS as a positive one.
  wheel(e, cx) {
    const raw = e.delta.y || e.delta.x || (e.delta_lines?.y ?? 0) * TAB_HEIGHT;
    const delta = window()?.platform === "windows" ? -raw : raw;
    if (!delta) return;
    this.offset = Math.min(Math.max(this.offset + delta, 0), this.maxOffset());
    cx.notify();
  }

  // The first space follows the saved layout clicks. Only a space switch
  // restores a panel from the tab row's own store.
  syncPanel(space, panel, body, enabled, cx) {
    if (!space || !panel) return;
    const now = shownPanel(panel, body);
    const stored = savedPanels()[space.id];
    if (space.id !== this.space) {
      const switching = this.space !== undefined;
      this.space = space.id;
      this.pending = null;
      const want = enabled.includes(stored) ? stored : null;
      if (switching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    // Keep choices for panels available in a different composition.
    if (now !== null || typeof stored !== "string" || enabled.includes(stored)) {
      this.savePanel(space.id, now);
    }
  }

  syncTerminalView(space, root, sidebar, cx) {
    const cover = findNode(root, "terminal-recovery");
    const terminal = findNode(root, "main");
    if (!cover || !terminal || checking()) return false;
    const enabled = window()?.platform === "windows" && !settings().wsl && (!sidebar?.hidden || this.recoveryRequest);
    const connection = enabled ? machines().find(machine => !machine.name)?.layout : null;
    let recovery = enabled ? shared(RECOVERY_VIEW) : null;
    const reconnected = connection === "ready" && this.recoveryConnection !== "ready" && recovery?.spaces !== null;
    if (enabled && (!this.recoveryRequest || reconnected)) {
      const request = `${Date.now()}-${Math.random()}`;
      this.recoveryRequest = request;
      recovery = { request, spaces: null };
      setShared(RECOVERY_VIEW, recovery);
      cx.timer.after(35000, () => {
        const current = shared(RECOVERY_VIEW);
        if (current?.request !== request || current.spaces?.length === 0) return;
        if (shared("layout") === "herdr-readable") {
          run("layout.show", { id: terminal.id });
          run("layout.hide", { id: cover.id });
        }
        setShared(RECOVERY_VIEW, { request, spaces: [] });
      });
    }
    this.recoveryConnection = connection;
    const waiting = Boolean(enabled && connection !== "unavailable" && !space?.machine &&
      (recovery?.spaces === null || recovery?.spaces?.includes(space?.id)));
    if (this.recoveryWaiting !== waiting) {
      this.recoveryWaiting = waiting;
      cx.spawn(async () => {
        if (this.recoveryWaiting !== waiting) return;
        run(waiting ? "layout.hide" : "layout.show", { id: terminal.id });
        run(waiting ? "layout.show" : "layout.hide", { id: cover.id });
      });
    }
    return waiting;
  }

  render(cx) {
    const t = theme();
    if (this.actionOverlay) return this.actionOverlay.render(t);
    const space = spaces().find(p => p.active);
    const root = layout(), sidebar = findNode(root, SIDEBAR.id), w = window();
    const recovering = this.syncTerminalView(space, root, sidebar, cx);
    const shown = recovering ? [] : space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    this.tabs = shown;
    const allPanes = panes();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    // With the sidebar gone the sheet would touch the window's edge: give it the same margin as on the right.
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.reveal(active);
    }
    const max = this.maxOffset();
    this.offset = Math.min(Math.max(this.offset, 0), max);
    const thumb = this.thumbWidth();
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    const tabRoom = rowWidth - left - right - restore - captionWidth - 28;
    const showActions = Boolean(space && selected) && tabRoom >= 120;
    const compactActions = tabRoom < 330;
    const contentRoom = tabRoom - (showActions ? (compactActions ? 60 : 145) : 0);
    // Keep room for the active tab before giving any of it to the panels.
    const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);
    const iconWidths = enabled.filter(panel => panel === "files" || panel === "changes").length * 32;
    const panelLabels = contentRoom >= 110 + panelWidths;
    const panelIcons = panelLabels || contentRoom >= 110 + iconWidths;
    const tabWidth = contentRoom - (panelLabels ? panelWidths : panelIcons ? iconWidths : 0);
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, icon, label, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, el => el.bg(t.raised)).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(action).child(icon);
    // A full-screen program that paints its own background (black, say) fills the sheet under the
    // active tab: the tab takes that color too, so it still reads as part of the sheet.
    const onSheet = allPanes.filter(p => p.tab === selected);
    const sheetColor = (onSheet.find(p => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const activeFill = sheetColor ?? (this.hoveredTab === selected ? t.hover : t.background);
    const foot = side => svg(`mods/sheet-tabs/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(activeFill);
    const item = (c, i) => {
      const lead = allPanes.find(p => p.tab === c.id && p.program?.agent) ?? allPanes.find(p => p.tab === c.id);
      const program = lead?.program;
      const rawName = label(c, lead);
      const forked = FORK_PREFIX.test(rawName);
      const name = forked ? rawName.replace(FORK_PREFIX, "") : rawName;
      const ink = c.active ? sheetInk ?? t.foreground : t.muted;
      const squeeze = c.active && narrowTab;
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(c.active, el => el.bg(activeFill).font_medium()
          .when(Number.isFinite(tabWidth), tab => tab.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(name)))
        .when(!c.active, el => el.hover(s => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = c.id; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from && from !== c.id && shown.some(tab => tab.id === from)) run("tab.move", { id: from, index: i + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "sheet-side-explorer", kind: "popup", width: 216, props: { menu: "tab", tab: c.id, space: space.id } }); })
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(c.active ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .when(forked, el => el.child(svg("mods/sheet-side-explorer/fork.svg").size(12).flex_none().text_color(c.active ? ink : t.dim)))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active && !squeeze, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active && !compact, el => el.px(9))
        .on_hover((hovered, cx) => {
          if (hovered) this.hoveredTab = c.id;
          else if (this.hoveredTab === c.id) this.hoveredTab = null;
          else return;
          cx.notify();
        })
        .on_size_change((size, cx) => {
          this.tabWidths[c.id] = size.width / settings().zoom;
          // A rename or status dot on this or an earlier tab can push the active one out.
          if (i > active) return;
          this.reveal(active);
          cx.notify();
        })
        .child(tab)
        .when(c.active && !compact, el => el.child(foot("left").left(0)))
        .when(c.active && !compact, el => el.child(foot("right").right(0)));
    };
    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    this.syncPanel(space, panel, body, enabled, cx);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(28).px(9).gap(6).flex_none().items_center().rounded(7)
        .accessibility_label(label).when(!panelLabels, el => el.tooltip(label))
        .text_size(12.5).when(on, el => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click((_e, cx) => this.choosePanel(space, on ? null : id, cx)).child(svg(icon).size(14)).when(panelLabels, el => el.child(label));
    };
    const windowIcon = name => svg(`mods/tabs/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : windows ? 28 : 22;
    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") { this.pressed = null; this.drag = null; return; }
        if (this.drag) this.slide(e.position.x, cx);
      })
      .on_mouse_up("left", () => { this.pressed = null; this.drag = null; })
      .on_scroll_wheel((e, cx) => { if (!recovering) this.wheel(e, cx); })
      .on_hover((hot, cx) => { if (hot === this.hot) return; this.hot = hot; cx.notify(); })
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .child(div().relative().flex_initial().min_w(0).h_full().overflow_hidden()
        .on_size_change(({ width }, cx) => {
          this.room = width / settings().zoom;
          if (active >= 0) this.reveal(active);
          cx.notify();
        })
        // Shifted, not margined: a negative margin would shrink this box to the
        // strip's visible width, so the room it reports would follow the offset.
        .child(h_flex().relative().left(-this.offset).h_full().items_end().flex_none().children(shown.map(item)))
        // Herdr's own bar: a 6 px thumb 4 px into a 9 px lane, cut off by it,
        // in the foreground at 35% (55% while dragged).
        .when(max > 0 && (this.hot || this.drag), el => el.child(
          div().id("tab-bar").absolute().left(0).right(0).top(6).h(9)
            .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = null; this.drag = { x: e.position.x, at: this.offset }; })
            .child(div().absolute().left((this.room - thumb) * (this.offset / max)).top(4).h(5).w(thumb).bg(t.foreground + (this.drag ? "8c" : "59")))
        )))
      .when(!recovering, el => el.child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .when(showActions, el => el.child(actionControl(this, t, space, selected, compactActions)))
        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Git", "mods/workspace-chrome/git-branch.svg")))
        .when(w?.buttons, el => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
