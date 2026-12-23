import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyPendingRestore, collectState, createBackups, exportState, openBackup, sealBackup, stageRestore } from "../dist/service/backups.js";
import { RuntimeStore } from "../dist/runtime/store.js";
import { isStatePath } from "../dist/service/app-data.js";

const PASSPHRASE = "correct horse battery";
// Stands in for the system credential store.
const protect = { encrypt: (value) => `locked:${value}`, decrypt: (value) => value.replace(/^locked:/, "") };

async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), "honeycomb-backups-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "app");
  const folder = join(base, "backups");
  await mkdir(join(root, "workflows"), { recursive: true });
  await mkdir(join(root, "runtime"), { recursive: true });
  await writeFile(join(root, "workspace.json"), "private chat");
  await writeFile(join(root, "workflows", "plan.json"), "plan");
  await writeFile(join(root, "workflows", "plan.json.tmp"), "half");
  await writeFile(join(root, "runtime", "owner-token"), "secret token");
  const clock = { now: Date.parse("2026-12-22T10:00:00Z") };
  const create = () => createBackups({ root: () => root, protect, now: () => clock.now });
  return { base, root, folder, clock, create, backups: create() };
}

test("a backup is encrypted, needs its passphrase and leaves out credentials", async (t) => {
  const { root, folder, backups } = await setup(t);
  const status = await backups.enable(folder, PASSPHRASE);
  assert.equal(status.enabled, true);
  const [name] = await readdir(folder);
  const path = join(folder, name);
  const raw = await readFile(path);
  assert.equal(raw.includes("private chat"), false);
  assert.equal((await readFile(join(root, "backup-settings.json"), "utf8")).includes(PASSPHRASE), false);
  const { files } = await backups.read(path, PASSPHRASE);
  assert.deepEqual([...files.keys()], ["workspace.json", "workflows/plan.json"]);
  assert.equal(files.get("workspace.json").toString(), "private chat");
  await assert.rejects(backups.read(path, "the wrong passphrase"), /passphrase is wrong/);
  raw[raw.length - 1] ^= 1;
  await writeFile(path, raw);
  await assert.rejects(backups.read(path, PASSPHRASE), /passphrase is wrong, or the backup is damaged/);
  await writeFile(path, "something else");
  await assert.rejects(backups.read(path, PASSPHRASE), /not a Honeycomb backup/);
});

test("weak passphrases and folders inside the app data are refused", async (t) => {
  const { root, folder, backups } = await setup(t);
  await assert.rejects(backups.enable(folder, "short"), /at least 12/);
  await assert.rejects(backups.enable(join(root, "backups"), PASSPHRASE), /outside/);
  assert.equal(backups.status().enabled, false);
});

test("a daily backup runs once a day, survives a restart and keeps seven without touching other files", async (t) => {
  const { folder, clock, create, backups } = await setup(t);
  await backups.enable(folder, PASSPHRASE);
  await writeFile(join(folder, "honeycomb-ffffffff-2020-01-01T000000.hcbackup"), "another computer");
  await writeFile(join(folder, "notes.txt"), "mine");
  await backups.runIfDue();
  assert.equal((await readdir(folder)).length, 3);
  const later = create();
  await later.load();
  for (let day = 0; day < 9; day++) {
    clock.now += 24 * 60 * 60 * 1000;
    await later.runIfDue();
  }
  const names = await readdir(folder);
  assert.equal(names.length, 9);
  assert.ok(names.includes("notes.txt") && names.includes("honeycomb-ffffffff-2020-01-01T000000.hcbackup"));
  assert.equal(names.some((name) => name.includes("2026-12-22")), false);
});

test("a failed first backup leaves backups off", async (t) => {
  const { base, backups } = await setup(t);
  await writeFile(join(base, "file"), "");
  await assert.rejects(backups.enable(join(base, "file"), PASSPHRASE));
  assert.equal(backups.status().enabled, false);
});

test("a restore replaces saved state on the next start and keeps the earlier data", async (t) => {
  const { root } = await setup(t);
  await stageRestore(root, new Map([["workspace.json", Buffer.from("restored")], ["agent-graphs/definitions/a.json", Buffer.from("graph")]]));
  assert.equal(await readFile(join(root, "workspace.json"), "utf8"), "private chat");
  assert.equal(await applyPendingRestore(root, async () => {}), true);
  assert.equal(await readFile(join(root, "workspace.json"), "utf8"), "restored");
  assert.equal(await readFile(join(root, "agent-graphs", "definitions", "a.json"), "utf8"), "graph");
  await assert.rejects(readFile(join(root, "workflows", "plan.json")), { code: "ENOENT" });
  assert.equal(await readFile(join(root, "before-restore", "workspace.json"), "utf8"), "private chat");
  assert.equal(await readFile(join(root, "runtime", "owner-token"), "utf8"), "secret token");
  assert.equal(await applyPendingRestore(root, async () => {}), false);
});

test("a restore interrupted halfway finishes without losing the earlier data", async (t) => {
  const { root } = await setup(t);
  await stageRestore(root, new Map([["workspace.json", Buffer.from("restored")]]));
  await mkdir(join(root, "before-restore"));
  await writeFile(join(root, "before-restore", "workspace.json"), "private chat");
  await writeFile(join(root, "restore.saved"), "");
  await writeFile(join(root, "workspace.json"), "half written");
  assert.equal(await applyPendingRestore(root, async () => {}), true);
  assert.equal(await readFile(join(root, "workspace.json"), "utf8"), "restored");
  assert.equal(await readFile(join(root, "before-restore", "workspace.json"), "utf8"), "private chat");
});

test("a backup cannot name a file outside the saved state", async () => {
  for (const path of ["../x", "workflows/../../x", "workflows/..", "runtime/owner-token", "C:/x", "workflows\\x", "workflows/a:b", "/etc/x", "workflows/", "workflows/x."]) {
    assert.equal(isStatePath(path), false, path);
  }
  const key = Buffer.alloc(32);
  const sealed = await sealBackup(new Map([["../escape", Buffer.from("x")]]), key, Buffer.alloc(16), "2026-01-01");
  await assert.rejects(openBackup(sealed, { key }), /does not recognize/);
});

test("an export is readable and holds no API keys", async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, "workspace.json"), JSON.stringify({ runs: [{ prompt: "hello" }, { prompt: `use ghp_${"a1B2c3D4".repeat(4)}` }] }));
  await writeFile(join(root, "chat-connections.json"), JSON.stringify({ version: 1, profiles: [{ name: "Mine", encryptedKey: "c2VjcmV0" }] }));
  const text = await exportState(root, "2026-12-22");
  assert.equal(text.includes("c2VjcmV0"), false);
  const { data } = JSON.parse(text);
  assert.equal(data["workspace.json"].runs[0].prompt, "hello");
  assert.equal(data["workspace.json"].runs[1].prompt, "use [redacted]");
  assert.equal(data["chat-connections.json"][0].name, "Mine");
  assert.equal((await collectState(root)).has("runtime/owner-token"), false);
});

function addRun(store, id, status) {
  const now = "2026-12-22T10:00:00.000Z";
  store.database.prepare(`INSERT INTO runs (id, owner_id, project_id, project_path, goal, prompt, request_id, input_hash, config_revision, status, created_at, updated_at)
    VALUES (?, 'local-user', 'p', 'C:/p', 'goal', 'prompt', ?, 'hash', 1, ?, ?, ?)`).run(id, id, status, now, now);
}

test("background run history is backed up while in use, without credentials, and never restarts work", async (t) => {
  const { root, folder, backups } = await setup(t);
  const live = new RuntimeStore(join(root, "runtime", "runtime.db"));
  addRun(live, "done", "completed");
  addRun(live, "paused", "waiting");
  live.saveCredential("private-token-hash", { ownerId: "local-user", role: "owner" });
  await backups.enable(folder, PASSPHRASE);
  assert.equal(live.database.prepare("SELECT status FROM runs WHERE id = 'paused'").get().status, "waiting");
  assert.deepEqual((await readdir(join(root, "runtime"))).filter((name) => name.includes("snapshot")), []);

  const exported = await exportState(root, "2026-12-22");
  assert.equal(exported.includes("private-token-hash"), false);
  assert.deepEqual(JSON.parse(exported).data.backgroundRuns.runs.map((run) => run.status), ["completed", "waiting"]);

  const { files } = await backups.read(join(folder, (await readdir(folder))[0]), PASSPHRASE);
  assert.equal(files.get("runtime/runtime.db").includes("private-token-hash"), false);
  addRun(live, "later", "completed");
  await stageRestore(root, files);
  let stopped = 0;
  await applyPendingRestore(root, async () => { stopped++; live.database.close(); });
  assert.equal(stopped, 1);
  const restored = new RuntimeStore(join(root, "runtime", "runtime.db"));
  assert.deepEqual(restored.database.prepare("SELECT id, status FROM runs ORDER BY id").all().map((run) => ({ ...run })),
    [{ id: "done", status: "completed" }, { id: "paused", status: "interrupted" }]);
  assert.deepEqual(restored.reconcile().waiting, []);
  restored.database.close();
  const kept = new RuntimeStore(join(root, "before-restore", "runtime", "runtime.db"));
  assert.equal(kept.database.prepare("SELECT count(*) AS count FROM runs").get().count, 3);
  kept.database.close();
  assert.equal(await readFile(join(root, "runtime", "owner-token"), "utf8"), "secret token");
});

test("a backup without run history leaves the current history alone", async (t) => {
  const { root } = await setup(t);
  await writeFile(join(root, "runtime", "runtime.db"), "current");
  await stageRestore(root, new Map([["workspace.json", Buffer.from("restored")]]));
  await applyPendingRestore(root, async () => assert.fail("The runtime does not need to stop."));
  assert.equal(await readFile(join(root, "runtime", "runtime.db"), "utf8"), "current");
});
