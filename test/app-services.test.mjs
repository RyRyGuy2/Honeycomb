import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { test } from "node:test";
import { cleanLogText, createAppLog } from "../dist/service/app-log.js";
import { createAppSettings, isNewer, parseRelease } from "../dist/service/updates.js";
import { createChatProfileStore } from "../dist/service/chat-profiles.js";
import { createWorkspaceStore } from "../dist/service/workspace.js";
import { requireReasonableRequest } from "../dist/service/request-size.js";
import { installOpenCodeRelease } from "../dist/providers/opencode-install.js";
import { parseProfile } from "../dist/shared/app-info.js";
import { callRuntime, createRuntimeIpc, runtimeEndpointPath } from "../dist/runtime/ipc.js";

async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-services-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("the error log removes credentials and the home folder, and stays small", async (t) => {
  const file = join(await folder(t), "honeycomb.log");
  const log = createAppLog(() => file);
  log.error("Failed", new Error(`Bearer abcdefghijklmnopqrstuvwxyz in ${join(homedir(), "project")}`));
  const text = await readFile(file, "utf8");
  assert.match(text, /\[redacted\]/);
  assert.equal(text.includes("abcdefghijklmnopqrstuvwxyz"), false);
  assert.equal(text.includes(homedir()), false);
  assert.ok(cleanLogText("x".repeat(20_000)).length < 10_000);
  await writeFile(file, "x".repeat(1024 * 1024 + 1));
  log.error("next");
  assert.ok((await stat(file)).size < 1_000);
  assert.ok((await stat(`${file}.1`)).size > 1024 * 1024);
});

test("only a later published version counts as an update", () => {
  assert.equal(isNewer("v0.10.0", "0.9.9"), true);
  assert.equal(isNewer("0.1.0", "0.1.0"), false);
  assert.equal(isNewer("0.1.0", "0.2.0"), false);
  assert.equal(isNewer("nightly", "0.1.0"), false);
  assert.deepEqual(parseRelease({ tag_name: "v0.3.0", body: "Fixes" }, "0.1.0"), { version: "0.3.0", required: false });
  assert.deepEqual(parseRelease({ tag_name: "v0.3.0", body: "Fixes\n\n**Minimum version:** 0.2.0" }, "0.1.0"), { version: "0.3.0", required: true });
  assert.deepEqual(parseRelease({ tag_name: "v0.3.0", body: "Minimum version: 0.2.0" }, "0.2.0"), { version: "0.3.0", required: false });
  assert.equal(parseRelease({ tag_name: "v0.3.0", draft: true }, "0.1.0"), undefined);
});

test("automatic update checks follow the setting and run once a day", async (t) => {
  const filename = join(await folder(t), "app-settings.json");
  let calls = 0;
  let now = Date.parse("2026-12-22T10:00:00Z");
  let response = () => new Response(JSON.stringify({ tag_name: "v0.2.0" }));
  const create = (version = "0.1.0") => createAppSettings({ filename: () => filename, version, automatic: true, now: () => now,
    fetch: async () => { calls++; return response(); } });
  const settings = create();
  assert.equal((await settings.check(false)).available.version, "0.2.0");
  await settings.check(false);
  assert.equal(calls, 1);
  await settings.setAutomatic(false);
  now += 48 * 60 * 60 * 1000;
  await settings.check(false);
  assert.equal(calls, 1);
  const updated = create("0.2.0");
  await updated.load();
  assert.equal(updated.status().automatic, false);
  assert.equal(updated.status().available, undefined);
  response = () => new Response("", { status: 404 });
  assert.equal((await settings.check(true)).available, undefined);
  response = () => { throw new Error("offline"); };
  await assert.rejects(settings.check(true), /Could not check for updates/);
  await settings.setAutomatic(true);
  now += 48 * 60 * 60 * 1000;
  assert.equal((await settings.check(false)).available, undefined);
});

test("an unreadable history file is kept before it is replaced", async (t) => {
  const root = await folder(t);
  const store = createWorkspaceStore(() => join(root, "workspace.json"));
  assert.equal(await store.load(), undefined);
  assert.equal(store.damaged(), undefined);
  await writeFile(join(root, "workspace.json"), '{"version":1,"runs":[');
  assert.equal(await store.load(), undefined);
  assert.equal(await readFile(store.damaged(), "utf8"), '{"version":1,"runs":[');
  assert.equal((await readdir(root)).length, 2);
});

test("a new connection over the internet needs HTTPS, and local servers do not", async (t) => {
  const root = await folder(t);
  const store = createChatProfileStore(() => join(root, "chat.json"), { encrypt: (value) => value, decrypt: (value) => value });
  const save = (baseUrl) => store.save({ preset: "vllm", name: "Test", baseUrl });
  for (const url of ["http://example.com/v1", "http://8.8.8.8/v1", "http://172.32.0.1/v1", "http://10.example.com/v1", "http://localhost.example.com/v1"]) {
    await assert.rejects(save(url), /HTTPS/, url);
  }
  for (const url of ["https://example.com/v1", "http://localhost:8000/v1", "http://127.0.0.1:1/v1", "http://[::1]:1/v1", "http://192.168.1.5/v1", "http://nas.local/v1"]) await save(url);
});

test("profile names cannot leave the app data folder", () => {
  assert.equal(parseProfile(""), undefined);
  assert.equal(parseProfile("staging"), "staging");
  for (const name of ["..", "../x", "a/b", "a\\b", "A", "a".repeat(21)]) assert.throws(() => parseProfile(name), /profile name/);
});

test("the runtime slows repeated wrong credentials, never the right one, and keeps configuration owner-only", async (t) => {
  const dataDir = await folder(t);
  const endpoint = { path: runtimeEndpointPath(dataDir), dataDir };
  const roles = [{ ownerId: "o", role: "owner" }, { ownerId: "o", role: "worker", workerId: "w" }];
  let answers = [];
  const ipc = createRuntimeIpc({
    endpoint, service: { configChanged() {} }, config: () => ({ revision: 4 }), log() {}, store: { credential: () => answers.shift() },
  });
  await ipc.listen();
  t.after(() => ipc.close());
  const call = (method) => callRuntime(endpoint, "t".repeat(64), method);
  assert.deepEqual(await call("ping"), { ok: true });
  answers = [roles[1]];
  await assert.rejects(call("reload_config"), /cannot use this method/);
  for (let index = 0; index < 10; index++) await assert.rejects(call("routes"), /not valid/);
  let start = performance.now();
  await assert.rejects(call("routes"), /not valid/);
  assert.ok(performance.now() - start > 900);
  answers = [roles[0]];
  start = performance.now();
  assert.deepEqual(await call("reload_config"), { revision: 4 });
  assert.ok(performance.now() - start < 500);
});

test("an oversized request from the window is refused, and a large document is not", () => {
  requireReasonableRequest({ content: "x".repeat(2_000_000), nested: [{ ok: true }, null, undefined] });
  assert.throws(() => requireReasonableRequest({ content: "x".repeat(17_000_000) }), /too large/);
  assert.throws(() => requireReasonableRequest(["aaaa", { b: "bbbb" }], 8), /too large/);
  const loop = {};
  loop.self = loop;
  assert.throws(() => requireReasonableRequest(loop, 1_000), /too large/);
});

test("accepted terms are remembered, and a changed version is asked again", async (t) => {
  const filename = join(await folder(t), "app-settings.json");
  const create = () => createAppSettings({ filename: () => filename, version: "0.1.0", automatic: false });
  const settings = create();
  assert.equal(settings.agreed(), false);
  await settings.setAgreed();
  const later = create();
  await later.load();
  assert.equal(later.agreed(), true);
  await writeFile(filename, JSON.stringify({ version: 1, agreed: "2020-01-01" }));
  const changed = create();
  await changed.load();
  assert.equal(changed.agreed(), false);
});

/** An uncompressed ZIP with the given entries. */
function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data, mode = 0o100755 } of entries) {
    const file = Buffer.from(name);
    const body = Buffer.from(data);
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt32LE(crc32(body), 10);
    shared.writeUInt32LE(body.length, 14);
    shared.writeUInt32LE(body.length, 18);
    shared.writeUInt16LE(file.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), shared, file, body]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE((mode << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from("PK\x01\x02"), Buffer.from([20, 3]), shared, tail, file]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(entries.length, 4);
  end.writeUInt16LE(entries.length, 6);
  end.writeUInt32LE(directory.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...locals, directory, Buffer.from("PK\x05\x06"), end]);
}

test("installing OpenCode writes only the expected program from the download", async (t) => {
  const root = await folder(t);
  const install = (archive, change = {}) => installOpenCodeRelease(root, {
    version: "1.0.0", url: "https://example.com/a.zip", sha256: createHash("sha256").update(archive).digest("hex"), executable: "opencode.exe", ...change,
  }, async (file) => assert.equal(await readFile(file, "utf8"), "program"), async () => new Response(archive));
  await install(zip([{ name: "extra/readme.txt", data: "skip" }, { name: "opencode.exe", data: "program" }]));
  const target = join(root, "connectors", "opencode", "1.0.0");
  assert.deepEqual(await readdir(target), ["opencode.exe"]);
  await assert.rejects(install(zip([{ name: "opencode.exe", data: "C:/elsewhere", mode: 0o120777 }])), /unexpected link/);
  await assert.rejects(install(zip([{ name: "other.exe", data: "x" }])), /missing/);
  await assert.rejects(install(zip([{ name: "../../escape.txt", data: "x" }, { name: "opencode.exe", data: "program" }])));
  await assert.rejects(install(Buffer.from("not a zip")));
  await assert.rejects(install(zip([{ name: "opencode.exe", data: "program" }]), { sha256: "0".repeat(64) }), /checksum/);
  assert.deepEqual(await readdir(target), ["opencode.exe"]);
  assert.deepEqual(await readdir(root), ["connectors"]);
});
