import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { guardPolicyWrite, parseStoredPolicy, readPolicyFile, savePolicyFile } from "../dist/service/routing-policy-store.js";
import { newRoutingPolicy } from "../dist/shared/routing-policy.js";

const now = () => new Date(Date.UTC(2026, 11, 10, 12, 0, 0));

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "honeycomb-policy-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  return { directory, file: join(directory, "smart-settings.json"), backupDir: join(directory, "usage-backups") };
}

const policy = (revision = 1) => ({ ...newRoutingPolicy("primary", "Primary routes"), revision });

test("an old settings file without a policy key loads unchanged and keeps its other settings", async (t) => {
  const { file, backupDir } = await fixture(t);
  const old = { agentControl: 2, order: ["kilo"], freebuff: "fallback" };
  await writeFile(file, JSON.stringify(old));
  assert.deepEqual(await readPolicyFile(file), {});
  await savePolicyFile({ file, backupDir, policy: policy(1), now });
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.agentControl, 2);
  assert.deepEqual(saved.order, ["kilo"]);
  assert.equal(saved.freebuff, "fallback");
  assert.equal(saved.routingPolicy.id, "primary");
  assert.equal(saved.routingPolicy.schemaVersion, 1);
});

test("a missing settings file reports no policy and a damaged one reports an issue", async (t) => {
  const { directory, file } = await fixture(t);
  assert.deepEqual(await readPolicyFile(file), {});
  await writeFile(join(directory, "damaged.json"), "{not json");
  const damaged = await readPolicyFile(join(directory, "damaged.json"));
  assert.equal(damaged.policy, undefined);
  assert.match(damaged.issue, /not valid JSON/);
  assert.deepEqual(parseStoredPolicy(undefined), {});
  assert.match(parseStoredPolicy({ schemaVersion: 9 }).issue, /not supported/);
});

test("a policy written by a newer schema is refused and the file is preserved", async (t) => {
  const { file, backupDir } = await fixture(t);
  await writeFile(file, JSON.stringify({ routingPolicy: { ...policy(1), schemaVersion: 2 } }));
  const before = await readFile(file, "utf8");
  await assert.rejects(savePolicyFile({ file, backupDir, policy: policy(2), now }), /not supported by this version/);
  assert.equal(await readFile(file, "utf8"), before);
});

test("a save with an older revision is refused and a newer revision is accepted", async (t) => {
  const { file, backupDir } = await fixture(t);
  await writeFile(file, JSON.stringify({ routingPolicy: policy(3) }));
  const before = await readFile(file, "utf8");
  await assert.rejects(savePolicyFile({ file, backupDir, policy: policy(2), now }), /older than the saved revision 3/);
  assert.equal(await readFile(file, "utf8"), before);
  const newer = { ...policy(4), name: "Updated routes" };
  await savePolicyFile({ file, backupDir, policy: newer, now });
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.routingPolicy.revision, 4);
  assert.equal(saved.routingPolicy.name, "Updated routes");
});

test("a failed write keeps the old settings file intact", async (t) => {
  const { file, backupDir } = await fixture(t);
  await writeFile(file, JSON.stringify({ routingPolicy: policy(1), agentControl: 1 }));
  const before = await readFile(file, "utf8");
  // A directory where the temporary file goes makes the write fail before the rename.
  await mkdir(`${file}.tmp`, { recursive: true });
  await assert.rejects(savePolicyFile({ file, backupDir, policy: policy(2), now }));
  assert.equal(await readFile(file, "utf8"), before);
});

test("the settings file is backed up once, before the first policy write", async (t) => {
  const { file, backupDir } = await fixture(t);
  const old = { agentControl: 1, order: ["kilo"] };
  await writeFile(file, JSON.stringify(old));
  await savePolicyFile({ file, backupDir, policy: policy(1), now });
  const names = await readdir(backupDir);
  assert.equal(names.length, 1);
  assert.match(names[0], /^smart-settings-2026-12-10T12-00-00-000Z\.json$/);
  assert.deepEqual(JSON.parse(await readFile(join(backupDir, names[0]), "utf8")), old);
  await savePolicyFile({ file, backupDir, policy: policy(2), now });
  assert.equal((await readdir(backupDir)).length, 1, "later policy saves do not add backups");
});

test("the guard does nothing when there is no policy or no settings file", async (t) => {
  const { file, backupDir } = await fixture(t);
  await guardPolicyWrite({ file, backupDir, policy: undefined, now });
  await guardPolicyWrite({ file, backupDir, policy: policy(1), now });
  await assert.rejects(readdir(backupDir), { code: "ENOENT" });
});
