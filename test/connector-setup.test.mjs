import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnectorSetup, uvWindowsBootstrap } from "../dist/service/connector-setup.js";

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
    assert.equal(setup.info("hermes").installSupported, process.platform === "win32");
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
    assert.equal(setup.snapshots()[0].exitCode, 0);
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

test("native Windows setup uses the fixed official installer and sign-in for each provider", async () => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-native-setup-"));
  let selected, args, exit;
  const pty = { pid: 0, onData() {}, onExit(fn) { exit = fn; }, write() {}, resize() {}, kill() {} };
  const setup = createConnectorSetup({ root, send() {}, resolveExecutable: async () => ({ file: process.execPath, args: [] }) }, {
    installTarget: async (_root, spec) => { selected = spec; return { file: process.execPath, args: [], env: {} }; },
    spawn: (_file, launchArgs) => { args = launchArgs; return pty; }, terminate() {},
  });
  const expected = {
    kiro: ["https://cli.kiro.dev/install.ps1", ["login"]],
    junie: ["https://junie.jetbrains.com/install.ps1", []],
    cursor: ["https://x.ai/cli/unified/install.ps1", ["login"]],
    devin: ["https://static.devin.ai/cli/setup.ps1", ["auth", "login"]],
    hermes: ["https://hermes-agent.nousresearch.com/install.ps1", ["setup"]],
    nous: ["https://hermes-agent.nousresearch.com/install.ps1", ["setup", "--portal"]],
  };
  try {
    for (const [id, [url, login]] of Object.entries(expected)) {
      assert.equal(setup.info(id).installSupported, process.platform === "win32");
      await setup.open({ connector: id, action: "install" });
      assert.equal(selected.windowsInstaller, url);
      if (id === "hermes") assert.match(selected.windowsInstallerArgs, /-NonInteractive/);
      exit({ exitCode: 0 });
      const session = await setup.open({ connector: id, action: "login" });
      assert.deepEqual(args, login);
      setup.close(session.id);
    }
  } finally { setup.closeAll(); await rm(root, { recursive: true, force: true }); }
});

test("Windows native installer launches a fixed PowerShell command without executing it in the test", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-native-command-"));
  let launched;
  const pty = { pid: 0, onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
  const setup = createConnectorSetup({ root, send() {}, resolveExecutable: async () => null }, {
    spawn: (file, args, options) => { launched = { file, args, env: options.env }; return pty; }, terminate() {},
  });
  try {
    const session = await setup.open({ connector: "hermes", action: "install" });
    assert.match(launched.file, /powershell\.exe$/i);
    assert.ok(launched.args.includes("-NoProfile"));
    assert.match(launched.args.at(-1), /https:\/\/hermes-agent\.nousresearch\.com\/install\.ps1/);
    assert.match(launched.args.at(-1), /-NonInteractive -SkipBrowser -SkipComputerUse/);
    assert.equal(launched.env.PROCESSOR_ARCHITECTURE, process.env.PROCESSOR_ARCHITECTURE);
    setup.close(session.id);
  } finally { setup.closeAll(); await rm(root, { recursive: true, force: true }); }
});

test("uv bootstrap uses Astral's installer and only permits known connector packages", () => {
  for (const name of ["mistral-vibe", "alysis-code"]) {
    const command = uvWindowsBootstrap(name);
    assert.match(command, /https:\/\/astral\.sh\/uv\/install\.ps1/);
    assert.match(command, /\$env:HONEYCOMB_UV_EXE tool install --upgrade --python 3\.12/);
    assert.ok(command.endsWith(`${name}; exit $LASTEXITCODE`));
    assert.match(command, /\$LASTEXITCODE -ne 0/);
  }
  assert.throws(() => uvWindowsBootstrap("mistral-vibe; exit 0"), /Unsupported/);
});
