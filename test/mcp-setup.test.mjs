import assert from "node:assert/strict";
import test from "node:test";
import {
  clearFreebuffImportedOff, codexMcpAddArgs, codexMcpGetArgs, codexMcpRemoveArgs, formatArg, formatArgv,
  formatFreebuffMcpConfig, freebuffImportedOff, inspectFreebuffMcpConfig, mcpHttpUrl, mergeFreebuffMcpConfig,
} from "../dist/shared/mcp-setup.js";

const launch = {
  command: "C:/Program Files/Honeycomb/Honeycomb.exe",
  args: ["C:/Program Files/Honeycomb/resources/app.asar/dist/mcp/server.js"],
  env: { ELECTRON_RUN_AS_NODE: "1", HONEYCOMB_RUNTIME_DATA_DIR: "C:/Users/me/AppData/Roaming/Honeycomb/runtime" },
};

test("the localhost MCP link uses the loopback host and a valid token", () => {
  const token = "a".repeat(64);
  assert.equal(mcpHttpUrl(43127, token), `http://127.0.0.1:43127/mcp?token=${token}`);
  assert.throws(() => mcpHttpUrl(0, token), /port is not valid/);
  assert.throws(() => mcpHttpUrl(70_000, token), /port is not valid/);
  assert.throws(() => mcpHttpUrl(43127, "abc"), /token is not valid/);
});

test("the Codex setup command carries the app launch and runtime folder", () => {
  assert.deepEqual(codexMcpAddArgs("honeycomb", launch), [
    "mcp", "add", "honeycomb",
    "--env", "ELECTRON_RUN_AS_NODE=1",
    "--env", "HONEYCOMB_RUNTIME_DATA_DIR=C:/Users/me/AppData/Roaming/Honeycomb/runtime",
    "--", launch.command, launch.args[0],
  ]);
  assert.deepEqual(codexMcpRemoveArgs("honeycomb"), ["mcp", "remove", "honeycomb"]);
  assert.deepEqual(codexMcpGetArgs("honeycomb"), ["mcp", "get", "honeycomb", "--json"]);
});

test("a displayed setup command quotes paths with spaces", () => {
  assert.equal(formatArg("plain-value"), "plain-value");
  assert.equal(formatArg(launch.command), `"${launch.command}"`);
  assert.match(formatArgv(codexMcpAddArgs("honeycomb", launch)), /^mcp add honeycomb --env ELECTRON_RUN_AS_NODE=1/);
  assert.match(formatArgv([launch.command]), /^".*Honeycomb\.exe"$/);
});

test("Freebuff setup writes a stdio entry and keeps other servers and fields", () => {
  const copied = JSON.parse(formatFreebuffMcpConfig(launch));
  assert.deepEqual(copied, {
    mcpServers: {
      honeycomb: { type: "stdio", command: launch.command, args: launch.args, env: launch.env },
    },
  });
  const existing = JSON.stringify({
    mcpServers: { other: { command: "echo", args: ["keep"] } },
    note: "keep this field",
  }, null, 2);
  const merged = mergeFreebuffMcpConfig(existing, launch);
  assert.equal(merged.changed, true);
  const parsed = JSON.parse(merged.text);
  assert.deepEqual(parsed.mcpServers.other, { command: "echo", args: ["keep"] });
  assert.equal(parsed.note, "keep this field");
  assert.deepEqual(parsed.mcpServers.honeycomb, copied.mcpServers.honeycomb);
  assert.deepEqual(inspectFreebuffMcpConfig(merged.text, launch), { configured: true });
  const again = mergeFreebuffMcpConfig(merged.text, launch);
  assert.equal(again.changed, false);
  assert.equal(again.text, merged.text);
});

test("Freebuff setup replaces an imported entry and refuses damaged config", () => {
  const stale = JSON.stringify({
    mcpServers: {
      honeycomb: {
        type: "stdio",
        command: launch.command,
        args: ["freebuff-keychain:519202f0-f2e4-49c0-99ca-3696ae660da5"],
        env: {
          ELECTRON_RUN_AS_NODE: "freebuff-keychain:fc9c29a5-56dd-42cc-9ef9-cd9eff292221",
          HONEYCOMB_RUNTIME_DATA_DIR: "freebuff-keychain:5bc8ae5f-bb09-4f14-837a-d26178a08edc",
        },
      },
    },
  });
  assert.deepEqual(inspectFreebuffMcpConfig(stale, launch), { configured: false });
  const replaced = mergeFreebuffMcpConfig(stale, launch);
  assert.equal(replaced.changed, true);
  assert.doesNotMatch(replaced.text, /freebuff-keychain:/);
  assert.deepEqual(inspectFreebuffMcpConfig(replaced.text, launch), { configured: true });
  assert.equal(JSON.stringify(JSON.parse(replaced.text).mcpServers.honeycomb), JSON.stringify(JSON.parse(formatFreebuffMcpConfig(launch)).mcpServers.honeycomb));
  const extra = JSON.stringify({ mcpServers: { honeycomb: { ...JSON.parse(formatFreebuffMcpConfig(launch)).mcpServers.honeycomb, extra: true } } });
  assert.equal(inspectFreebuffMcpConfig(extra, launch).configured, false);
  assert.equal(inspectFreebuffMcpConfig("{broken", launch).invalid, "The existing MCP config is not valid JSON.");
  assert.throws(() => mergeFreebuffMcpConfig("{broken", launch), /left it unchanged/);
  assert.equal(inspectFreebuffMcpConfig(JSON.stringify({ mcpServers: [] }), launch).invalid, "The existing MCP config has an invalid mcpServers field.");
  assert.throws(() => mergeFreebuffMcpConfig(JSON.stringify({ mcpServers: [] }), launch), /invalid mcpServers field/);
});

test("Freebuff setup turns on an imported server without changing other off servers", () => {
  const off = JSON.stringify({ servers: ["honeycomb", "other"] }, null, 2);
  assert.equal(freebuffImportedOff(off), true);
  assert.equal(freebuffImportedOff(JSON.stringify({ servers: ["other"] })), false);
  assert.equal(freebuffImportedOff("{broken"), false);
  const cleared = clearFreebuffImportedOff(off);
  assert.equal(cleared.changed, true);
  assert.deepEqual(JSON.parse(cleared.text).servers, ["other"]);
  assert.equal(freebuffImportedOff(cleared.text), false);
  const again = clearFreebuffImportedOff(cleared.text);
  assert.equal(again.changed, false);
  assert.equal(again.text, cleared.text);
  const missing = clearFreebuffImportedOff(undefined);
  assert.deepEqual(missing, { text: undefined, changed: false });
  const broken = clearFreebuffImportedOff("{broken");
  assert.deepEqual(broken, { text: "{broken", changed: false });
});
