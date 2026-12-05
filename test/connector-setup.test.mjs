import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnectorSetup } from "../dist/service/connector-setup.js";

test("setup uses fixed targets, forwards terminal input and reports progress and exit", async () => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-setup-"));
  const events = [], calls = [];
  let data, exit, selected;
  const pty = { pid: 0, onData(fn) { data = fn; }, onExit(fn) { exit = fn; }, write(value) { calls.push(["input", value]); }, resize(...value) { calls.push(["resize", ...value]); }, kill() {} };
  const setup = createConnectorSetup({ root, send: e => events.push(e), resolveExecutable: async () => ({ file: process.execPath, args: ["launcher.js"] }) }, {
    installTarget: async (_root, spec) => { selected = spec; return { file: process.execPath, args: ["install"], env: {} }; },
    spawn: (file, args) => { calls.push([file, args]); return pty; }, terminate: () => calls.push(["terminated"]),
  });
  try {
    assert.throws(() => setup.info("__proto__"), /supported connector/);
    assert.equal(setup.info("hermes").loginSupported, true);
    assert.equal(setup.info("hermes").installSupported, false);
    await assert.rejects(setup.open({ connector: "vibe", action: "arbitrary command" }), /install or login/);
    const run = await setup.open({ connector: "omi", action: "install" });
    assert.equal(selected.npm, "@builditomi/cli");
    await assert.rejects(setup.open({ connector: "vibe", action: "login" }), /current connector setup/);
    data("Ready for sign in\r\n");
    setup.input({ id: run.id, data: "hello\r" });
    setup.resize({ id: run.id, cols: 90, rows: 20 });
    assert.throws(() => setup.resize({ id: run.id, cols: 999, rows: 20 }), /size/);
    exit({ exitCode: 0 });
    assert.equal(setup.snapshots()[0].state, "completed");
    assert.equal(events.at(-1).state, "completed");
    assert.deepEqual(events.map(e => e.sequence), [1, 2]);
    assert.ok(calls.some(c => c[0] === "input" && c[1] === "hello\r"));
    const login = await setup.open({ connector: "omi", action: "login" });
    assert.deepEqual(calls.at(-1)[1], ["launcher.js", "login"]);
    setup.close(login.id);
    assert.equal(events.at(-1).state, "cancelled");
    assert.ok(calls.some(c => c[0] === "terminated"));
  } finally { setup.closeAll(); await rm(root, { recursive: true, force: true }); }
});
