import assert from "node:assert/strict";
import test from "node:test";
import { codexMcpAddArgs, codexMcpGetArgs, codexMcpRemoveArgs, formatArg, formatArgv } from "../dist/shared/mcp-setup.js";

const launch = {
  command: "C:/Program Files/Honeycomb/Honeycomb.exe",
  args: ["C:/Program Files/Honeycomb/resources/app.asar/dist/mcp/server.js"],
  env: { ELECTRON_RUN_AS_NODE: "1", HONEYCOMB_RUNTIME_DATA_DIR: "C:/Users/me/AppData/Roaming/Honeycomb/runtime" },
};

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
