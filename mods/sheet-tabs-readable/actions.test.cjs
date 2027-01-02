const assert = require("node:assert/strict");
const { registerHooks } = require("node:module");

const host = globalThis.herdrActionStub = {};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "herdr" || specifier === "gpui-kit" || specifier === "gpui-base") {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "stub:herdr") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const checking = () => Boolean(globalThis.herdrActionStub.checking);
          export const closeOverlay = (...args) => globalThis.herdrActionStub.closeOverlay?.(...args);
          export const hc = (...args) => globalThis.herdrActionStub.hc(...args);
          export const nextCommand = () => globalThis.herdrActionStub.nextCommand();
          export const notify = (...args) => globalThis.herdrActionStub.notify?.(...args);
          export const openOverlay = (...args) => globalThis.herdrActionStub.openOverlay?.(...args);
          export const panes = () => globalThis.herdrActionStub.panes();
          export const run = (...args) => globalThis.herdrActionStub.run(...args);
          export const settings = () => globalThis.herdrActionStub.settings();
          export const shared = (key) => globalThis.herdrActionStub.sharedMap.get(key);
          export const setShared = (key, value) => { globalThis.herdrActionStub.sharedMap.set(key, value); return null; };
          export const spaces = () => globalThis.herdrActionStub.spaces();
          export const terminalRows = (...args) => globalThis.herdrActionStub.terminalRows(...args);
          export const terminals = () => globalThis.herdrActionStub.terminals();
          export const window = () => globalThis.herdrActionStub.window();
        `,
      };
    }
    if (url === "stub:gpui-kit") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const element = new Proxy({}, { get: () => () => element });
          export const div = () => element;
          export const svg = () => element;
        `,
      };
    }
    if (url === "stub:gpui-base") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const chain = (id, onClickStore) => new Proxy(function () {}, {
            get(_target, prop) {
              if (prop === "then") return undefined;
              return (...args) => {
                if (prop === "on_click") onClickStore.set(id, args[0]);
                if (prop === "when" && args[0]) args[1](chain(id, onClickStore));
                if (prop === "id") return chain(args[0], onClickStore);
                return chain(id, onClickStore);
              };
            },
            apply() { return chain(id, onClickStore); },
          });
          export const __clicks = new Map();
          export const Button = { new: (id) => chain(id, __clicks) };
          export const h_flex = () => chain("h_flex", __clicks);
          export const v_flex = () => chain("v_flex", __clicks);
          export const Input = { new: () => chain("input", __clicks) };
          export const InputState = { new: () => ({ on() {}, focus() {}, value: () => "" }) };
          export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) };
        `,
      };
    }
    return next(url, context);
  },
});

(async () => {
  const { rowsToLogicalLines, listenActions, actionControl, ActionOverlay } = await import("./actions.js");
  const { __clicks } = await import("gpui-base");
  const row = (text, wrapped = false) => ({ cells: [{ text }], wrapped });
  assert.deepEqual(rowsToLogicalLines([row("PS D:\\long", true), row("\\path> "), row("  ")]),
    ["PS D:\\long\\path>", ""]);

  const source = { space: "sp1", tab: "tab1" };
  const space = { id: source.space, active: true, folder: "D:\\repo", tabs: [{ id: source.tab, active: true }] };
  const key = "t3-actions.actions.sp1";
  const list = [
    { id: "one", name: "Build", command: "npm run build", place: "tab" },
    { id: "two", name: "Build", command: "npm test", place: "right", cwd: "app" },
  ];
  const tasks = [], opened = [], sends = [], notifications = [], terminals = [], panes = [];
  let deliver, now = 1000;
  const originalNow = Date.now;
  Date.now = () => now;
  const cx = {
    spawn: fn => tasks.push(fn(cx)),
    sleep: async ms => { now += ms; },
    focus_handle: () => ({ focus() {} }),
  };
  Object.assign(host, {
    sharedMap: new Map([[key, { list }]]),
    settings: () => ({}),
    window: () => ({ platform: "windows" }),
    spaces: () => [space],
    panes: () => panes,
    terminals: () => terminals,
    notify: message => notifications.push(message),
    nextCommand: () => new Promise(resolve => { deliver = resolve; }),
    run: (name, args) => {
      if (name !== "terminal.open") return deliver(name.replace(/^sheet-tabs-readable\./, ""));
      opened.push(args);
    },
    terminalRows: () => ({ total: 2, rows: [row("PS D:\\repo", true), row("> ")] }),
    hc: async args => {
      sends.push(args);
      return { code: 0 };
    },
  });
  const attach = (address, args) => {
    terminals.unshift({ address, state: "live", argv: ["pwsh.exe", args.argv.join(" ")] });
    panes.push({ terminal: address });
  };
  const trigger = () => {
    actionControl({}, {}, space, source.tab, false);
    __clicks.get("action-primary")({}, cx);
  };
  const flush = async () => { await Promise.all(tasks.splice(0)); };

  try {
    listenActions(cx);
    tasks.shift();
    trigger();
    const overlay = new ActionOverlay({ actionScreen: "menu", source }, cx);
    overlay.menu({});
    __clicks.get("action-two")();
    await Promise.resolve();
    assert.equal(opened[0].argv[0], "pwsh.exe");
    assert.equal(opened[1].folder, "D:\\repo/app");
    assert.equal(opened[1].place, "right");
    assert.equal(host.sharedMap.get(key).last, "two");
    attach("t3", opened[1]);
    attach("t2", opened[0]);
    attach("t4", { argv: ["pwsh.exe"] });
    await flush();
    assert.deepEqual(sends, [
      ["send", "--json", "--", "t2", "npm run build"],
      ["send", "--json", "--", "t3", "npm test"],
    ]);

    host.terminalRows = () => null;
    host.hc = async args => {
      if (args[0] === "read") return { code: 0, stdout: "PS D:\\repo> \r\n" };
      sends.push(args);
      return { code: 1, stderr: "send failed" };
    };
    trigger();
    attach("t5", opened.at(-1));
    await flush();
    assert.equal(sends.at(-1)[3], "t5");
    assert.match(notifications.at(-1).body, /send failed/);

    host.terminalRows = () => ({ total: 1, rows: [row("Loading profile...")] });
    trigger();
    attach("t6", opened.at(-1));
    await flush();
    assert.equal(notifications.at(-1).title, "Action timed out");
    assert.equal(sends.length, 3);

    trigger();
    attach("t7", opened.at(-1));
    host.terminalRows = () => {
      panes.pop();
      return { total: 1, rows: [row("PS D:\\repo>")] };
    };
    await flush();
    assert.equal(sends.length, 3);

    host.settings = () => ({ wsl: "Ubuntu" });
    trigger();
    assert.deepEqual(opened.at(-1).argv, ["sh", "-c", "npm test"]);
    assert.equal(tasks.length, 0);
    space.tabs[0].active = false;
    trigger();
    assert.equal(notifications.at(-1).title, "The active tab changed");
  } finally {
    Date.now = originalNow;
  }
})();
