import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { configureManagedConnectorPaths, managedConnectorRoot, providers, resolveExecutable } from "../dist/providers/index.js";

/**
 * Kilo and Clixad are installed by Honeycomb into its managed npm folder, not onto PATH. The
 * runtime must find the same installs the desktop installed, or every saved route is unusable.
 */
test("discovery finds connectors in Honeycomb's managed npm folder", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-discovery-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const npm = join(root, "connectors", "managed", "npm");
  const kiloLauncher = join(npm, "node_modules", "@kilocode", "cli", "bin", "kilo");
  const clixadLauncher = join(npm, "node_modules", "clixad", "dist", "clixad.mjs");
  await mkdir(join(npm, "node_modules", "@kilocode", "cli", "bin"), { recursive: true });
  await mkdir(join(npm, "node_modules", "clixad", "dist"), { recursive: true });
  await writeFile(kiloLauncher, "// launcher\n");
  await writeFile(clixadLauncher, "// launcher\n");
  configureManagedConnectorPaths(root);

  const kilo = await resolveExecutable(providers.get("kilo"));
  assert.ok(kilo, "Kilo is found without being on PATH");
  assert.equal(kilo.args[0], kiloLauncher);
  assert.match(kilo.file, /node(?:\.exe)?$/i);

  const clixad = await resolveExecutable(providers.get("clixad"));
  assert.ok(clixad, "Clixad is found without being on PATH");
  assert.equal(clixad.args[0], clixadLauncher);
});

test("an old runtime config without a managed root finds installs beside its data folder", () => {
  const dataDir = join(tmpdir(), "Honeycomb", "runtime");
  assert.equal(managedConnectorRoot(undefined, dataDir), dirname(dataDir));
  assert.equal(managedConnectorRoot(undefined, join(tmpdir(), "elsewhere", "data")), undefined,
    "an unrelated folder is not treated as the Honeycomb root");
  assert.equal(managedConnectorRoot(join(tmpdir(), "custom"), dataDir), join(tmpdir(), "custom"),
    "the config value wins");
});

test("Kiro's user-local Windows install folder is part of discovery", () => {
  const kiro = providers.get("kiro");
  if (process.platform !== "win32") {
    assert.deepEqual(kiro.installDirectories, []);
    return;
  }
  assert.ok(kiro.installDirectories.some((directory) => /Kiro-Cli$/i.test(directory)),
    "Kiro's installer location is checked as well as PATH");
});
