import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { normalizeWorkspace } from "../dist/core/workspace.js";

const { outputText } = ts.transpileModule(readFileSync(new URL("../integrations/pi-extension/index.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});

async function sandbox(t, hasUI, widget = true) {
  const dir = mkdtempSync(join(tmpdir(), "al-pi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Run the actual extension with a controllable daemon instead of using real Pi or a detached process.
  for (const subdir of ["dist/core", "dist/daemon", "integrations/pi-extension"]) mkdirSync(join(dir, subdir), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "config.json"), JSON.stringify({ workspaces: [{ workspace_key: normalizeWorkspace(dir) }] }));
  writeFileSync(join(dir, "dist/core/workspace.js"),
    `export { normalizeWorkspace } from ${JSON.stringify(new URL("../dist/core/workspace.js", import.meta.url).href)};`);
  const lifecycle = join(dir, "dist/daemon/lifecycle.js");
  writeFileSync(lifecycle, `
    export class DaemonUnavailable extends Error {}
    export const mock = {};
    export const request = (...args) => mock.request(...args);
    export const ensureDaemon = (...args) => mock.ensureDaemon(...args);
    export const dataDir = () => { throw new Error("Expected isolated data dir"); };
  `);
  const source = join(dir, "integrations/pi-extension/index.js");
  writeFileSync(source, outputText);
  const { mock, DaemonUnavailable } = await import(pathToFileURL(lifecycle));
  const events = new EventEmitter();
  mock.request = (_dir, command, arg) => new Promise((resolve, reject) => {
    events.emit("ipc", { command, arg, resolve, reject });
  });
  mock.ensureDaemon = t.mock.fn(async () => {});
  const { default: agentLink } = await import(pathToFileURL(source));

  const timers = new Map();
  t.mock.method(globalThis, "setInterval", (tick, ms) => {
    const handle = { unref() {} };
    timers.set(handle, { tick, ms });
    return handle;
  });
  t.mock.method(globalThis, "clearInterval", (handle) => { timers.delete(handle); });
  const errors = t.mock.method(console, "error", () => {});
  const handlers = {};
  agentLink({ on: (name, handler) => { handlers[name] = handler; }, registerCommand() {} }, dir);
  let released = false;
  const staleReads = [];
  const setWidget = t.mock.fn();
  const ctx = new Proxy({ hasUI, cwd: dir, ui: widget ? { setWidget } : {}, isIdle: () => true,
    sessionManager: { getSessionFile: () => join(dir, "session.jsonl"), getLeafId: () => "leaf" } }, {
    get(target, name) {
      if (released) {
        staleReads.push(name);
        throw new Error("Session released");
      }
      return target[name];
    },
  });
  return {
    timers, staleReads, errors, setWidget, ensureDaemon: mock.ensureDaemon, DaemonUnavailable,
    start: () => handlers.session_start({}, ctx),
    shutdown: () => { handlers.session_shutdown(); released = true; },
    pull: () => handlers.before_agent_start({}, ctx),
    async ipc(trigger) {
      const pending = once(events, "ipc", { signal: AbortSignal.timeout(3000) });
      trigger();
      return (await pending)[0];
    },
  };
}

for (const [label, hasUI, widget] of [["no UI", false, true], ["UI without widgets", true, false]]) {
  test(`Pi host with ${label} wakes the daemon once without widget polling`, async (t) => {
    const box = await sandbox(t, hasUI, widget);
    const startup = await box.ipc(box.start);
    assert.equal(startup.command, "daemon-status");
    assert.equal(startup.arg, undefined);
    startup.reject(new box.DaemonUnavailable());
    await flush();
    assert.equal(box.ensureDaemon.mock.callCount(), 1);
    assert.equal(box.timers.size, 0);
    assert.equal(box.setWidget.mock.callCount(), 0);
    assert.equal(box.errors.mock.callCount(), 0);

    let pulling;
    const pull = await box.ipc(() => { pulling = box.pull(); });
    assert.equal(pull.command, "pi-pull");
    pull.resolve({ turnId: "turn", content: "unread" });
    assert.equal((await pulling).message.content, "unread");
  });
}

test("Pi widget shows pending sync and can refresh after an IPC error", async (t) => {
  const box = await sandbox(t, true);
  const first = await box.ipc(box.start);
  assert.equal(first.command, "pi-preview");
  first.resolve({ count: 2 });
  await flush();
  assert.deepEqual(box.setWidget.mock.calls[0].arguments,
    ["agent-link", ["检测到 2 轮新问答 · 输入 /sync 更新当前会话"]]);

  assert.equal(box.timers.size, 1);
  const [{ tick, ms }] = box.timers.values();
  assert.equal(ms, 2000);
  const failed = await box.ipc(tick);
  const error = new Error("unexpected IPC failure");
  failed.reject(error);
  await flush();
  assert.equal(box.errors.mock.callCount(), 1);
  assert.match(box.errors.mock.calls[0].arguments[0], /Pi sync status refresh failed/);
  assert.equal(box.errors.mock.calls[0].arguments[1], error);

  const next = await box.ipc(tick);
  next.resolve({ count: 0 });
  await flush();
  assert.deepEqual(box.setWidget.mock.calls[1].arguments, ["agent-link", undefined]);
  box.shutdown();
  assert.equal(box.timers.size, 0);
});

test("Pi shutdown clears the timer and discards a preview already in flight", async (t) => {
  const box = await sandbox(t, true);
  const pending = await box.ipc(box.start);
  assert.equal(box.timers.size, 1);
  box.shutdown();
  assert.equal(box.timers.size, 0);
  pending.resolve({ count: 2 });
  await flush();
  assert.deepEqual(box.staleReads, []);
  assert.equal(box.setWidget.mock.callCount(), 0);
  assert.equal(box.errors.mock.callCount(), 0);
});
