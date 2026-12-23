import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createConnectorPreferences } from "../dist/service/connector-preferences.js";

test("removed CLI connectors persist until restored", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-connector-preferences-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "connector-preferences.json");
  const store = createConnectorPreferences(() => file);
  await store.load();
  assert.equal(store.isHidden("codex"), false);
  await store.hide("codex");
  await store.hide("claude");
  assert.deepEqual(store.list(), ["codex", "claude"]);

  const reloaded = createConnectorPreferences(() => file);
  await reloaded.load();
  assert.equal(reloaded.isHidden("codex"), true);
  assert.equal(reloaded.isHidden("opencode"), false);
  await reloaded.restore("codex");

  const afterRestore = createConnectorPreferences(() => file);
  await afterRestore.load();
  assert.equal(afterRestore.isHidden("codex"), false);
  assert.equal(afterRestore.isHidden("claude"), true);
  const raw = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(raw, { version: 1, hidden: ["claude"] });
});

test("connector preferences reject non-CLI ids and unreadable files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-connector-preferences-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "connector-preferences.json");
  const store = createConnectorPreferences(() => file);
  await store.load();
  await assert.rejects(store.hide("chat:local"), /CLI connector/);
  await assert.rejects(store.restore("freebuff"), /CLI connector/);
  await assert.rejects(store.hide("unknown"), /CLI connector/);

  await writeFile(file, JSON.stringify({ version: 1, hidden: ["codex", "chat:local", "unknown"] }));
  const normalized = createConnectorPreferences(() => file);
  await normalized.load();
  assert.deepEqual(normalized.list(), ["codex"]);

  await writeFile(file, JSON.stringify({ version: 2, hidden: [] }));
  const invalid = createConnectorPreferences(() => file);
  await assert.rejects(invalid.load(), /Invalid connector preferences file/);
  await assert.rejects(invalid.hide("claude"), /could not read/);
});

test("the connector detail view and catalog wire remove and restore actions", async () => {
  const [page, app, preload, contracts] = await Promise.all([
    readFile(new URL("../src/renderer/components/ConnectorsView.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/renderer/connectors.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/main/preload.cts", import.meta.url), "utf8"),
    readFile(new URL("../src/shared/contracts.ts", import.meta.url), "utf8"),
  ]);
  assert.match(page, /id="remove-connector"/);
  assert.match(app, /api\.removeConnector\(providerId\)/);
  assert.match(app, /api\.restoreConnector\(connector\.id\)/);
  assert.match(preload, /removeConnector: \(id\) => invoke\("remove-connector", id\)/);
  assert.match(preload, /restoreConnector: \(id\) => invoke\("restore-connector", id\)/);
  assert.match(contracts, /"remove-connector": \(id: CliProviderId\) => void/);
  assert.match(contracts, /"restore-connector": \(id: CliProviderId\) => void/);
});
