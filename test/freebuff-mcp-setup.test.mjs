import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFreebuffMcpSetup } from "../dist/service/freebuff-mcp-setup.js";

const launch = {
  command: "C:/Program Files/Honeycomb/Honeycomb.exe",
  args: ["C:/Program Files/Honeycomb/resources/app.asar/dist/mcp/server.js"],
  env: {
    ELECTRON_RUN_AS_NODE: "1",
    HONEYCOMB_RUNTIME_DATA_DIR: "C:/Users/me/AppData/Roaming/Honeycomb/runtime",
  },
};

const entry = {
  type: "stdio",
  command: launch.command,
  args: launch.args,
  env: launch.env,
};

async function workspace(t) {
  const home = await mkdtemp(join(tmpdir(), "honeycomb-freebuff-mcp-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  return home;
}

test("Freebuff setup creates the shared home config and reports status", async (t) => {
  const home = await workspace(t);
  let found = true;
  const setup = createFreebuffMcpSetup({
    home: () => home,
    launch: () => launch,
    detectCli: async () => found ? { found: true } : { found: false, detail: "Install Freebuff." },
  });
  const before = await setup.status();
  assert.equal(before.found, true);
  assert.equal(before.configured, false);
  assert.equal(before.configPath, join(home, ".agents", "mcp.json"));
  assert.deepEqual(JSON.parse(setup.copyText()), { mcpServers: { honeycomb: entry } });
  await setup.setup();
  const saved = JSON.parse(await readFile(join(home, ".agents", "mcp.json"), "utf8"));
  assert.deepEqual(saved, { mcpServers: { honeycomb: entry } });
  assert.deepEqual(await readdir(join(home, ".agents")), ["mcp.json"]);
  const after = await setup.status();
  assert.equal(after.found, true);
  assert.equal(after.configured, true);
  found = false;
  const missing = await setup.status();
  assert.equal(missing.found, false);
  assert.equal(missing.configured, true);
});

test("Freebuff setup replaces a stale entry, keeps other config, and turns honeycomb on", async (t) => {
  const home = await workspace(t);
  const directory = join(home, ".agents");
  await mkdir(directory, { recursive: true });
  const configPath = join(directory, "mcp.json");
  const offPath = join(directory, "mcp-imported-off.json");
  await writeFile(configPath, JSON.stringify({
    mcpServers: {
      other: { command: "echo", args: ["keep"] },
      honeycomb: {
        type: "stdio",
        command: launch.command,
        args: ["freebuff-keychain:00000000-0000-0000-0000-000000000000"],
        env: {},
      },
    },
    note: "keep",
  }, null, 2));
  await writeFile(offPath, JSON.stringify({ servers: ["honeycomb", "other"] }, null, 2));
  const setup = createFreebuffMcpSetup({
    home: () => home,
    launch: () => launch,
    detectCli: async () => ({ found: true }),
  });
  const before = await setup.status();
  assert.equal(before.configured, false);
  await setup.setup();
  const savedText = await readFile(configPath, "utf8");
  assert.doesNotMatch(savedText, /freebuff-keychain/);
  const saved = JSON.parse(savedText);
  assert.deepEqual(saved.mcpServers.other, { command: "echo", args: ["keep"] });
  assert.equal(saved.note, "keep");
  assert.deepEqual(saved.mcpServers.honeycomb, entry);
  assert.deepEqual(JSON.parse(await readFile(offPath, "utf8")).servers, ["other"]);
  const after = await setup.status();
  assert.equal(after.configured, true);
  assert.equal(after.detail, undefined);
  assert.deepEqual((await readdir(directory)).sort(), ["mcp-imported-off.json", "mcp.json"]);
  const unchangedConfig = await readFile(configPath, "utf8");
  const unchangedOff = await readFile(offPath, "utf8");
  await setup.setup();
  assert.equal(await readFile(configPath, "utf8"), unchangedConfig);
  assert.equal(await readFile(offPath, "utf8"), unchangedOff);
  await writeFile(offPath, JSON.stringify({ servers: ["honeycomb", "other"] }, null, 2));
  const hidden = await setup.status();
  assert.equal(hidden.configured, false);
  assert.match(hidden.detail, /imported server that is off/);
  await setup.setup();
  assert.deepEqual(JSON.parse(await readFile(offPath, "utf8")).servers, ["other"]);
  assert.equal((await setup.status()).configured, true);
});

test("Freebuff setup leaves damaged or oversized config unchanged", async (t) => {
  const home = await workspace(t);
  const directory = join(home, ".agents");
  await mkdir(directory, { recursive: true });
  const configPath = join(directory, "mcp.json");
  const setup = createFreebuffMcpSetup({
    home: () => home,
    launch: () => launch,
    detectCli: async () => ({ found: true }),
  });
  await writeFile(configPath, "{broken");
  const brokenStatus = await setup.status();
  assert.equal(brokenStatus.configured, false);
  assert.match(brokenStatus.detail, /not valid JSON/);
  await assert.rejects(() => setup.setup(), /not valid JSON.*left it unchanged/s);
  assert.equal(await readFile(configPath, "utf8"), "{broken");
  const huge = JSON.stringify({ mcpServers: {}, pad: "x".repeat(1_048_600) });
  await writeFile(configPath, huge);
  const hugeStatus = await setup.status();
  assert.equal(hugeStatus.configured, false);
  assert.match(hugeStatus.detail, /larger than 1048576 bytes/);
  await assert.rejects(() => setup.setup(), /larger than 1048576 bytes/);
  assert.equal(await readFile(configPath, "utf8"), huge);
  assert.deepEqual(await readdir(directory), ["mcp.json"]);
});

test("Freebuff setup ignores a damaged import-off list", async (t) => {
  const home = await workspace(t);
  const directory = join(home, ".agents");
  await mkdir(directory, { recursive: true });
  const configPath = join(directory, "mcp.json");
  const offPath = join(directory, "mcp-imported-off.json");
  await writeFile(configPath, JSON.stringify({ mcpServers: { honeycomb: entry } }));
  await writeFile(offPath, "{broken");
  const setup = createFreebuffMcpSetup({
    home: () => home,
    launch: () => launch,
    detectCli: async () => ({ found: true }),
  });
  assert.equal((await setup.status()).configured, true);
  await setup.setup();
  assert.equal(await readFile(offPath, "utf8"), "{broken");
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).mcpServers.honeycomb.command, launch.command);
});
