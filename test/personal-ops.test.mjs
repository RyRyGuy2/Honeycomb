import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, after } from "node:test";
import { fileURLToPath } from "node:url";
import {
  backupAppData, checkSqliteIntegrity, redactHomePath, restoreBackup, verifyBackup,
} from "../scripts/personal-backup.mjs";
import {
  collectDiagnostics, redactSecrets, redactString, renderDiagnosticsMarkdown, sanitizeForSharing, stripPrivateContent,
} from "../scripts/personal-diagnostics.mjs";

const SECRET_API_KEY = "sk-test-FAKE-SECRET-1234567890abcdef";
const FAKE_BEARER = "Bearer abcdefghijklmnop1234567890";
const OWNER_TOKEN = "0123456789abcdef".repeat(4);
const ENCRYPTED_BLOB = `${Buffer.from("fake encrypted key material for tests").toString("base64")}ABCDEFGH`;
const PROMPT_TEXT = "PRIVATE_PROMPT_do_not_export_42";
const GOAL_TEXT = "PRIVATE_GOAL_do_not_export_43";
const RESULT_TEXT = "PRIVATE_RESULT_do_not_export_44";
const SUMMARY_TEXT = "PRIVATE_SUMMARY_do_not_export_45";
const PRIVATE_USAGE = "PRIVATE_USAGE_LINE_do_not_export_46";
const SECRET_LOG_TOKEN = "logtok_FAKE_SECRET_123456";
const PRIVATE_CONNECTION = "Private Connection Name";
const PRIVATE_URL = "https://private.example.invalid/api";
const SCRIPT_BACKUP = fileURLToPath(new URL("../scripts/personal-backup.mjs", import.meta.url));
const SCRIPT_DIAGNOSTICS = fileURLToPath(new URL("../scripts/personal-diagnostics.mjs", import.meta.url));

const temporaryRoots = [];
after(async () => {
  for (const root of temporaryRoots) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

async function makeRoot() {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-personal-ops-"));
  temporaryRoots.push(root);
  return root;
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function createFixture({ minimal = false } = {}) {
  const root = await makeRoot();
  const dataDir = join(root, "app-data");
  await mkdir(dataDir, { recursive: true });
  await writeJson(join(dataDir, "workspace.json"), {
    version: 1,
    folder: { name: "Demo Project", path: "C:/Projects/Demo" },
    projects: [{ name: "Demo Project", path: "C:/Projects/Demo" }],
    runs: [{
      id: "chat-1", providerId: "codex", providerName: "Codex", mode: "code", status: "completed",
      prompt: PROMPT_TEXT, events: [{ type: "message", text: RESULT_TEXT }], usage: {}, revision: 1,
    }],
    worktrees: [{
      id: "wt-record-1", branch: "honeycomb/edit-1", path: join(dataDir, "worktrees", "wt-1"),
      baseCommit: "abcdef1", state: "kept", repository: "C:/Projects/Demo", createdAt: "2026-12-14T00:00:00.000Z",
    }],
  });
  if (minimal) return { root, dataDir };

  await writeJson(join(dataDir, "chat-connections.json"), {
    version: 1,
    profiles: [{
      id: "chat:test-1", preset: "openrouter", name: PRIVATE_CONNECTION,
      baseUrl: PRIVATE_URL, model: "test/model", encryptedKey: ENCRYPTED_BLOB,
    }],
  });
  await writeJson(join(dataDir, "connector-preferences.json"), { version: 1, hidden: ["claude"] });
  await writeJson(join(dataDir, "smart-settings.json"), {
    agentControl: 1, order: ["codex"], disabled: [], freebuff: "fallback",
    strengths: [{ connector: "codex", model: "gpt-test", strengths: ["coding"], billing: "free" }],
    allowOverage: false,
    usageBudgets: [{ connector: "codex", model: "gpt-test", limit: 10, unit: "requests", period: "day", timezone: "local", used: 0, since: 0 }],
  });
  await writeFile(join(dataDir, "codex-model"), "gpt-test-model\n", "utf8");
  await writeJson(join(dataDir, "workflows", "demo.json"), { id: "demo", name: "Demo workflow", description: "", steps: [] });
  await writeJson(join(dataDir, "agent-graphs", "definitions", "graph-1.json"), { id: "graph-1", name: "Demo graph" });
  await mkdir(join(dataDir, "usage-backups"), { recursive: true });
  await writeFile(join(dataDir, "usage-journal.jsonl"), `${JSON.stringify({ kind: "sample", id: "s1", at: 1, connector: "codex", note: PRIVATE_USAGE })}\n`, "utf8");
  await writeFile(join(dataDir, "usage-backups", "corrupt-123.jsonl"), `${PRIVATE_USAGE}\n`, "utf8");
  await writeFile(join(dataDir, "workspace.json.tmp"), "{ partial", "utf8");

  await mkdir(join(dataDir, "worktrees", "wt-1", "node_modules", "pkg"), { recursive: true });
  await writeFile(join(dataDir, "worktrees", "wt-1", "hello.txt"), "worktree content\n", "utf8");
  await writeFile(join(dataDir, "worktrees", "wt-1", ".git"), "gitdir: C:/Projects/Demo/.git/worktrees/wt-1\n", "utf8");
  await writeFile(join(dataDir, "worktrees", "wt-1", "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");

  await mkdir(join(dataDir, "runtime", "worktrees", "rt-1"), { recursive: true });
  await writeFile(join(dataDir, "runtime", "worktrees", "rt-1", "note.txt"), "runtime worktree\n", "utf8");
  await writeJson(join(dataDir, "runtime", "config.json"), {
    revision: 7,
    allowedProjects: ["C:/Projects/Demo"],
    connectors: [{ connector: "codex", models: ["gpt-test"], edit: true }],
    coordinatorRoutes: ["codex/gpt-test"],
    workerRoutes: [],
    maxConcurrentAssignments: 2,
    maxAssignmentsPerRun: 12,
    maxAttemptsPerAssignment: 2,
    leaseMs: 120000,
    externalClaimWindowMs: 3000,
    budgets: [],
  });
  await writeFile(join(dataDir, "runtime", "runtime.version"), "1\n", "utf8");
  await writeFile(join(dataDir, "runtime", "owner-token"), `${OWNER_TOKEN}\n`, "utf8");
  await writeFile(join(dataDir, "runtime", "runtime.json"), JSON.stringify({ pid: 1234 }), "utf8");
  await mkdir(join(dataDir, "runtime", "runtime.owner"), { recursive: true });
  await writeFile(join(dataDir, "runtime", "runtime.owner", "lock"), "pid", "utf8");
  await writeFile(join(dataDir, "runtime", "runtime.log"), `2026-12-15T00:00:00Z ERROR run failed token=${SECRET_LOG_TOKEN}\n2026-12-15T00:00:01Z started\n`, "utf8");
  await writeFile(join(dataDir, "runtime", "runtime-start.log"), "ERROR start failed\n", "utf8");

  await mkdir(join(dataDir, "connectors", "managed", "npm"), { recursive: true });
  await writeFile(join(dataDir, "connectors", "managed", "npm", "x.js"), "// install\n", "utf8");
  await mkdir(join(dataDir, "Partitions", "browser-profile"), { recursive: true });
  await writeFile(join(dataDir, "Partitions", "browser-profile", "Cookies"), "cookie data\n", "utf8");
  await mkdir(join(dataDir, "Cache"), { recursive: true });
  await writeFile(join(dataDir, "Cache", "data"), "cache\n", "utf8");

  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(join(dataDir, "runtime", "runtime.db"));
  try {
    database.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE runs (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL, project_path TEXT NOT NULL,
        goal TEXT NOT NULL, prompt TEXT NOT NULL, request_id TEXT NOT NULL, input_hash TEXT NOT NULL,
        config_revision INTEGER NOT NULL, route_id TEXT, worker_route TEXT, coordinator TEXT,
        coordinator_model TEXT, status TEXT NOT NULL, waiting_reason TEXT, reason TEXT, summary TEXT,
        result TEXT, result_json TEXT, error TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
      );
      CREATE TABLE run_events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run_id, seq));
      CREATE TABLE workers (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
        capabilities TEXT NOT NULL, project_ids TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE artifacts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, attempt_id TEXT, kind TEXT NOT NULL, path TEXT, sha256 TEXT, bytes INTEGER, created_at TEXT NOT NULL);
      CREATE TABLE route_health (connector TEXT PRIMARY KEY, status TEXT NOT NULL, detail TEXT NOT NULL, action TEXT, observed_at TEXT NOT NULL);
    `);
    const insertRun = database.prepare(`
      INSERT INTO runs (id, owner_id, project_id, project_path, goal, prompt, request_id, input_hash, config_revision, status, summary, result, error, created_at, updated_at)
      VALUES (?, 'owner-1', 'project-1', 'C:/Projects/Demo', ?, ?, ?, 'hash', 7, ?, ?, ?, ?, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')
    `);
    insertRun.run("run-completed-1", GOAL_TEXT, PROMPT_TEXT, "req-1", "completed", SUMMARY_TEXT, RESULT_TEXT, null);
    insertRun.run("run-interrupted-1", "private goal 2", "private prompt 2", "req-2", "interrupted", "private summary 2", null, "private error 2");
    insertRun.run("run-running-1", "private goal 3", "private prompt 3", "req-3", "running", null, null, null);
    database.prepare("INSERT INTO run_events (run_id, seq, type, at, data) VALUES ('run-completed-1', 0, 'message', '2026-12-15T00:00:00Z', ?)").run(JSON.stringify({ text: RESULT_TEXT }));
    const insertWorker = database.prepare("INSERT INTO workers (id, owner_id, name, kind, capabilities, project_ids, created_at, last_seen_at, revoked) VALUES (?, 'owner-1', ?, 'native', '[]', '[]', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z', ?)");
    insertWorker.run("worker-active", "worker one", 0);
    insertWorker.run("worker-revoked", "worker two", 1);
    database.prepare("INSERT INTO artifacts (id, run_id, kind, path, created_at) VALUES ('artifact-1', 'run-completed-1', 'diff', 'C:/secret/project/file.txt', '2026-12-15T00:00:00Z')").run();
    database.prepare("INSERT INTO route_health (connector, status, detail, action, observed_at) VALUES ('codex', 'auth-required', ?, 'refresh', '2026-12-15T00:00:00Z')").run(`token=${SECRET_LOG_TOKEN}`);
  } finally {
    database.close();
  }
  return { root, dataDir };
}

test("backup creates a verified manifest and excludes transient and sensitive content", async () => {
  const { root, dataDir } = await createFixture();
  const outDir = join(root, "backup-1");
  const result = await backupAppData({ dataDir, outDir, now: new Date("2026-12-15T10:00:00.000Z") });
  assert.equal(result.ok, true);
  assert.equal(result.verification.ok, true);
  assert.equal(result.verification.database.integrity, "ok");

  const manifest = JSON.parse(await readFile(join(outDir, "manifest.json"), "utf8"));
  assert.equal(manifest.format, "honeycomb-backup");
  assert.equal(manifest.version, 1);
  assert.equal(manifest.createdAt, "2026-12-15T10:00:00.000Z");
  const paths = manifest.files.map((entry) => entry.path);
  for (const expected of [
    "workspace.json", "chat-connections.json", "connector-preferences.json", "smart-settings.json", "codex-model",
    "workflows/demo.json", "agent-graphs/definitions/graph-1.json", "usage-journal.jsonl",
    "usage-backups/corrupt-123.jsonl", "runtime/config.json", "runtime/runtime.version",
    "runtime/runtime.db", "worktrees/wt-1/hello.txt", "worktrees/wt-1/.git", "runtime/worktrees/rt-1/note.txt",
  ]) {
    assert.ok(paths.includes(expected), `manifest should include ${expected}`);
  }
  for (const forbidden of ["runtime/owner-token", "runtime/runtime.json", "runtime/runtime.log", "runtime/runtime-start.log", "workspace.json.tmp"]) {
    assert.equal(paths.includes(forbidden), false, `manifest should not include ${forbidden}`);
  }
  assert.equal(paths.some((path) => path.startsWith("connectors/") || path.startsWith("Partitions/") || path.startsWith("Cache/")), false);
  assert.equal(paths.some((path) => path.includes("node_modules")), false);

  const databaseEntry = manifest.files.find((entry) => entry.path === "runtime/runtime.db");
  assert.equal(databaseEntry.kind, "sqlite-snapshot");
  assert.equal(databaseEntry.sha256.length, 64);
  assert.ok(databaseEntry.bytes > 0);
  assert.equal(manifest.sqlite.snapshot, "runtime/runtime.db");
  assert.equal(manifest.sqlite.integrity, "ok");
  assert.ok(manifest.files.every((entry) => entry.bytes >= 0 && /^[a-f0-9]{64}$/.test(entry.sha256)));

  assert.ok(manifest.missing.includes("checkpoints.json"));
  assert.ok(Array.isArray(manifest.excluded) && manifest.excluded.some((entry) => entry.path === "runtime/owner-token"));
  assert.ok(manifest.sensitive.length > 0);
  assert.ok(manifest.notes.some((note) => /Projects|project/i.test(note)));

  const verify = await verifyBackup(outDir);
  assert.equal(verify.ok, true);
  assert.equal(verify.filesChecked, manifest.files.length);
  assert.deepEqual(verify.errors, []);
  assert.equal(verify.database.present, true);
  assert.equal(verify.database.integrity, "ok");

  // The live folder was not changed and the backup output must stay outside it.
  await assert.rejects(backupAppData({ dataDir, outDir: join(dataDir, "nested-backup") }), /outside the app-data folder/i);
  await assert.rejects(backupAppData({ dataDir, outDir }), /not empty/i);
});

test("verify detects tampering, extra files and a broken database snapshot", async () => {
  const { root, dataDir } = await createFixture();
  const outDir = join(root, "backup-tamper");
  await backupAppData({ dataDir, outDir });

  await appendFile(join(outDir, "data", "workspace.json"), " \n", "utf8");
  await writeFile(join(outDir, "data", "extra.txt"), "unexpected", "utf8");
  await writeFile(join(outDir, "data", "runtime", "runtime.db"), "not a sqlite database", "utf8");

  const verify = await verifyBackup(outDir);
  assert.equal(verify.ok, false);
  assert.ok(verify.errors.some((error) => error.includes("workspace.json") && /SHA-256 mismatch/i.test(error)));
  assert.ok(verify.errors.some((error) => error.includes("extra.txt") && /not listed/i.test(error)));
  assert.ok(verify.errors.some((error) => error.includes("runtime.db") && /SHA-256 mismatch/i.test(error)));
  assert.ok(verify.errors.some((error) => error.includes("runtime.db") && /integrity check failed/i.test(error)));
  assert.equal(verify.database.integrity, "failed");

  const missing = await verifyBackup(join(root, "no-such-backup"));
  assert.equal(missing.ok, false);
  assert.ok(missing.errors[0].length > 0);

  // Restoring from a tampered backup must refuse before copying anything.
  const target = join(root, "restore-after-tamper");
  await assert.rejects(restoreBackup({ backupDir: outDir, toDir: target, liveDataDir: dataDir }), /failed verification/i);
  assert.equal(existsSync(target), false);
});

test("restore writes a verified isolated copy and refuses live or non-empty targets", async () => {
  const { root, dataDir } = await createFixture();
  const outDir = join(root, "backup-restore");
  const backup = await backupAppData({ dataDir, outDir });

  const restored = join(root, "restored-copy");
  const result = await restoreBackup({ backupDir: outDir, toDir: restored, liveDataDir: dataDir, now: new Date("2026-12-15T11:00:00.000Z") });
  assert.equal(result.ok, true);
  assert.equal(result.filesRestored, backup.manifest.files.length);
  assert.equal(result.database.present, true);
  assert.equal(result.database.integrity, "ok");
  assert.equal(result.restoredTo, restored);

  const originalWorkspace = await readFile(join(dataDir, "workspace.json"), "utf8");
  assert.equal(await readFile(join(restored, "workspace.json"), "utf8"), originalWorkspace);
  const connections = JSON.parse(await readFile(join(restored, "chat-connections.json"), "utf8"));
  assert.equal(connections.profiles[0].encryptedKey, ENCRYPTED_BLOB);
  const preferences = JSON.parse(await readFile(join(restored, "connector-preferences.json"), "utf8"));
  assert.deepEqual(preferences.hidden, ["claude"]);
  assert.equal(await readFile(join(restored, "worktrees", "wt-1", "hello.txt"), "utf8"), "worktree content\n");
  assert.equal(existsSync(join(restored, "runtime", "owner-token")), false);
  assert.equal(existsSync(join(restored, "connectors")), false);

  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(join(restored, "runtime", "runtime.db"), { readOnly: true });
  try {
    const rows = database.prepare("SELECT id, status, result FROM runs ORDER BY id").all();
    assert.deepEqual(rows.map((row) => [row.id, row.status]).sort(), [
      ["run-completed-1", "completed"], ["run-interrupted-1", "interrupted"], ["run-running-1", "running"],
    ]);
    assert.equal(rows.find((row) => row.id === "run-completed-1").result, RESULT_TEXT);
    assert.deepEqual(database.prepare("PRAGMA integrity_check").all().map((row) => Object.values(row)[0]), ["ok"]);
  } finally {
    database.close();
  }

  const busy = join(root, "busy-target");
  await mkdir(busy, { recursive: true });
  await writeFile(join(busy, "keep.txt"), "existing", "utf8");
  await assert.rejects(restoreBackup({ backupDir: outDir, toDir: busy, liveDataDir: dataDir }), /not empty/i);
  assert.equal(await readFile(join(busy, "keep.txt"), "utf8"), "existing");

  await assert.rejects(restoreBackup({ backupDir: outDir, toDir: dataDir, liveDataDir: dataDir }), /live Honeycomb data folder/i);
  const emptyLive = join(root, "empty-live-folder");
  await assert.rejects(restoreBackup({ backupDir: outDir, toDir: emptyLive, liveDataDir: emptyLive }), /live Honeycomb data folder/i);
  assert.equal(existsSync(emptyLive), false);
  await assert.rejects(restoreBackup({ backupDir: outDir, toDir: join(dataDir, "inside-live"), liveDataDir: dataDir }), /live Honeycomb data folder/i);
  await assert.rejects(restoreBackup({ backupDir: outDir, toDir: outDir, liveDataDir: dataDir }), /backup folder itself|not empty/i);
  await assert.rejects(restoreBackup({ backupDir: outDir, liveDataDir: dataDir }), /--to/i);
});

test("diagnostics redacts secrets, excludes prompts and results, and reports counts", async () => {
  const { root, dataDir } = await createFixture();
  const pkg = JSON.parse(await readFile(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
  const diagnostics = await collectDiagnostics({ dataDir, now: new Date("2026-12-15T12:00:00.000Z") });

  assert.equal(diagnostics.format, "honeycomb-diagnostics");
  assert.equal(diagnostics.generatedAt, "2026-12-15T12:00:00.000Z");
  assert.equal(diagnostics.app.version, pkg.version);
  assert.equal(diagnostics.system.node, process.version);
  assert.equal(diagnostics.dataDirPresent, true);
  assert.equal(diagnostics.homePathRedacted, true);

  const expectsHomeRedaction = dataDir.toLowerCase().startsWith(homedir().toLowerCase());
  if (expectsHomeRedaction) {
    assert.ok(diagnostics.dataDir.startsWith("<home>"));
    assert.equal(diagnostics.dataDir.toLowerCase().includes(homedir().toLowerCase()), false);
  } else {
    assert.equal(diagnostics.dataDir, dataDir);
  }

  const database = diagnostics.runtime.database;
  assert.equal(database.present, true);
  assert.equal(database.integrity, "ok");
  assert.equal(database.schemaVersion, 1);
  assert.deepEqual(database.runsByStatus, { completed: 1, interrupted: 1, running: 1 });
  assert.deepEqual(database.workersByState, { active: 1, revoked: 1 });
  assert.deepEqual(database.routeHealthByStatus, { "auth-required": 1 });
  assert.equal(database.artifactCount, 1);
  assert.equal(database.runEventCount, 1);

  assert.equal(diagnostics.workspace.present, true);
  assert.equal(diagnostics.workspace.projectCount, 1);
  assert.equal(diagnostics.workspace.chatRunCount, 1);
  assert.deepEqual(diagnostics.workspace.runsByStatus, { completed: 1 });
  assert.deepEqual(diagnostics.workspace.worktreesByState, { kept: 1 });

  assert.equal(diagnostics.connectors.chatConnections.count, 1);
  assert.deepEqual(diagnostics.connectors.chatConnections.presets, ["openrouter"]);
  assert.equal(diagnostics.connectors.chatConnections.encryptedKeyCount, 1);
  assert.equal(diagnostics.connectors.smartRouting.present, true);
  assert.deepEqual(diagnostics.connectors.smartRouting.order, ["codex"]);
  assert.equal(diagnostics.connectors.runtimeConfig.revision, 7);
  assert.equal(diagnostics.connectors.runtimeConfig.allowedProjectCount, 1);
  assert.deepEqual(diagnostics.connectors.runtimeConfig.connectors, [{ connector: "codex", modelCount: 1, edit: true, coordinate: true }]);
  assert.deepEqual(diagnostics.connectors.modelSelectionFiles, ["codex"]);

  assert.equal(diagnostics.logs.length, 2);
  assert.ok(diagnostics.logs.every((log) => log.errorLineCount === 1));
  assert.ok(diagnostics.hints.some((hint) => /interrupted/i.test(hint)));
  assert.ok(diagnostics.hints.some((hint) => /temporary file/i.test(hint)));
  assert.ok(diagnostics.hints.some((hint) => /quarantined usage/i.test(hint)));
  assert.ok(diagnostics.hints.some((hint) => /auth-required/i.test(hint)));
  assert.ok(diagnostics.hints.some((hint) => /worktree/i.test(hint)));
  assert.equal(diagnostics.privacy.uploaded, false);

  const serialized = JSON.stringify(diagnostics);
  for (const privateValue of [
    PROMPT_TEXT, GOAL_TEXT, RESULT_TEXT, SUMMARY_TEXT, PRIVATE_USAGE, SECRET_LOG_TOKEN,
    SECRET_API_KEY, OWNER_TOKEN, ENCRYPTED_BLOB, PRIVATE_CONNECTION, PRIVATE_URL, "C:/Projects/Demo",
    "C:/secret/project/file.txt", "private prompt", "private goal", "private result", "private summary",
  ]) {
    assert.equal(serialized.includes(privateValue), false, `diagnostics must not include ${privateValue}`);
  }

  const markdown = renderDiagnosticsMarkdown(diagnostics);
  assert.ok(markdown.includes("# Honeycomb diagnostics"));
  assert.ok(markdown.includes("## Runtime database"));
  assert.ok(markdown.includes("Integrity: ok"));
  assert.ok(markdown.includes("Runs by status"));
  for (const privateValue of [PROMPT_TEXT, RESULT_TEXT, OWNER_TOKEN, ENCRYPTED_BLOB, SECRET_LOG_TOKEN, PRIVATE_CONNECTION]) {
    assert.equal(markdown.includes(privateValue), false, `markdown must not include ${privateValue}`);
  }

  const withPaths = await collectDiagnostics({ dataDir, showPaths: true });
  assert.equal(withPaths.dataDir, dataDir);
  assert.equal(withPaths.homePathRedacted, false);
});

test("redaction helpers mask secret-like text and remove private fields", () => {
  const input = {
    apiKey: SECRET_API_KEY,
    encryptedKey: ENCRYPTED_BLOB,
    token: OWNER_TOKEN,
    password: "hunter2-secret",
    prompt: PROMPT_TEXT,
    result: RESULT_TEXT,
    nested: {
      authorization: FAKE_BEARER,
      note: `use ${SECRET_API_KEY} at ${homedir()}\\project`,
      keep: "visible",
    },
    list: [{ content: PROMPT_TEXT, label: "ok" }],
  };
  const stripped = stripPrivateContent(input);
  assert.equal("prompt" in stripped, false);
  assert.equal("result" in stripped, false);
  assert.equal("prompt" in input, true, "the input object is not changed");
  assert.equal(stripped.list[0].content, undefined);
  assert.equal(stripped.list[0].label, "ok");

  const sanitized = sanitizeForSharing(input);
  assert.equal(sanitized.apiKey, "[REDACTED]");
  assert.equal(sanitized.encryptedKey, "[REDACTED]");
  assert.equal(sanitized.token, "[REDACTED]");
  assert.equal(sanitized.password, "[REDACTED]");
  assert.equal(sanitized.nested.authorization, "[REDACTED]");
  assert.equal(sanitized.nested.keep, "visible");
  assert.ok(sanitized.nested.note.includes("[REDACTED]"));
  assert.ok(!sanitized.nested.note.includes(SECRET_API_KEY));
  assert.ok(sanitized.nested.note.includes("<home>"));
  const serialized = JSON.stringify(sanitized);
  for (const secret of [SECRET_API_KEY, OWNER_TOKEN, ENCRYPTED_BLOB, PROMPT_TEXT, RESULT_TEXT, FAKE_BEARER, "hunter2-secret", homedir()]) {
    assert.equal(serialized.includes(secret), false, `sanitized output must not include ${secret}`);
  }

  assert.equal(redactString("token=abcd1234secret ok"), "token=[REDACTED] ok");
  assert.equal(redactString(`Bearer abcdefghijkl12345`), "Bearer [REDACTED]");
  assert.equal(redactString(`key ${SECRET_API_KEY} end`), "key [REDACTED] end");
  assert.equal(redactString(`token ${OWNER_TOKEN}`), "token [REDACTED]");
  assert.deepEqual(redactSecrets({ headers: { cookie: "session=abc" }, safe: "yes" }), { headers: { cookie: "[REDACTED]" }, safe: "yes" });
  assert.equal(redactHomePath(`${homedir()}\\x`), "<home>\\x");
});

test("missing optional files and absent folders are handled", async () => {
  const { root, dataDir } = await createFixture({ minimal: true });
  const outDir = join(root, "backup-minimal");
  const backup = await backupAppData({ dataDir, outDir });
  assert.equal(backup.ok, true);
  assert.ok(backup.manifest.files.some((entry) => entry.path === "workspace.json"));
  for (const missing of ["runtime/runtime.db", "runtime/config.json", "workflows", "agent-graphs", "chat-connections.json", "connector-preferences.json"]) {
    assert.ok(backup.manifest.missing.includes(missing), `missing should include ${missing}`);
  }
  assert.equal(backup.manifest.sqlite, undefined);
  const verify = await verifyBackup(outDir);
  assert.equal(verify.ok, true);
  assert.equal(verify.database.present, false);

  const restored = join(root, "restored-minimal");
  const result = await restoreBackup({ backupDir: outDir, toDir: restored, liveDataDir: dataDir });
  assert.equal(result.ok, true);
  assert.equal(result.filesRestored, 1);
  assert.equal(result.database.present, false);
  assert.equal(await readFile(join(restored, "workspace.json"), "utf8"), await readFile(join(dataDir, "workspace.json"), "utf8"));

  const diagnostics = await collectDiagnostics({ dataDir });
  assert.equal(diagnostics.runtime.database.present, false);
  assert.ok(diagnostics.hints.some((hint) => /No runtime database/i.test(hint)));

  const absent = join(root, "does-not-exist");
  const absentDiagnostics = await collectDiagnostics({ dataDir: absent });
  assert.equal(absentDiagnostics.dataDirPresent, false);
  assert.equal(absentDiagnostics.runtime.database.present, false);
  assert.deepEqual(absentDiagnostics.inventory, []);
  assert.ok(absentDiagnostics.hints.some((hint) => /not found/i.test(hint)));

  await assert.rejects(backupAppData({ dataDir: absent, outDir: join(root, "backup-absent") }), /does not exist/i);
  await assert.rejects(restoreBackup({ backupDir: absent, toDir: join(root, "restore-nowhere"), liveDataDir: dataDir }), /failed verification/i);
});

test("CLI backup, verify, restore and diagnostics run end to end", async () => {
  const { root, dataDir } = await createFixture();
  const outDir = join(root, "cli-backup");
  const run = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 60_000 });

  const backup = run(SCRIPT_BACKUP, ["backup", "--data-dir", dataDir, "--out", outDir]);
  assert.equal(backup.status, 0, backup.stderr);
  const backupOutput = JSON.parse(backup.stdout);
  assert.equal(backupOutput.ok, true);

  const verify = run(SCRIPT_BACKUP, ["verify", "--backup", outDir]);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).ok, true);

  const restored = join(root, "cli-restored");
  const restore = run(SCRIPT_BACKUP, ["restore", "--backup", outDir, "--to", restored, "--data-dir", dataDir]);
  assert.equal(restore.status, 0, restore.stderr);
  assert.equal(JSON.parse(restore.stdout).ok, true);
  assert.equal(JSON.parse(restore.stdout).database.integrity, "ok");

  const refused = run(SCRIPT_BACKUP, ["restore", "--backup", outDir, "--to", dataDir, "--data-dir", dataDir]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /live Honeycomb data folder/i);

  const diagnostics = run(SCRIPT_DIAGNOSTICS, ["--data-dir", dataDir, "--format", "json"]);
  assert.equal(diagnostics.status, 0, diagnostics.stderr);
  const report = JSON.parse(diagnostics.stdout);
  assert.equal(report.format, "honeycomb-diagnostics");
  assert.equal(report.runtime.database.integrity, "ok");
  const outputText = `${diagnostics.stdout}${diagnostics.stderr}`;
  for (const secret of [SECRET_API_KEY, OWNER_TOKEN, ENCRYPTED_BLOB, PROMPT_TEXT, RESULT_TEXT, SECRET_LOG_TOKEN]) {
    assert.equal(outputText.includes(secret), false, `CLI output must not include ${secret}`);
  }

  const reportFile = join(root, "report.md");
  const markdown = run(SCRIPT_DIAGNOSTICS, ["--data-dir", dataDir, "--format", "md", "--out", reportFile]);
  assert.equal(markdown.status, 0, markdown.stderr);
  const reportText = await readFile(reportFile, "utf8");
  assert.ok(reportText.includes("# Honeycomb diagnostics"));
  assert.equal(reportText.includes(PROMPT_TEXT), false);
  assert.equal(reportText.includes(OWNER_TOKEN), false);
});

test("snapshot captures committed data and reports corrupt databases", async () => {
  const root = await makeRoot();
  const source = join(root, "runtime.db");
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(source);
  try {
    database.exec("CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL); INSERT INTO runs VALUES ('r1', 'completed');");
  } finally {
    database.close();
  }
  const target = join(root, "snapshot.db");
  const { snapshotRuntimeDatabase } = await import("../scripts/personal-backup.mjs");
  await snapshotRuntimeDatabase(source, target);
  const integrity = await checkSqliteIntegrity(target);
  assert.equal(integrity.ok, true);
  const copy = new DatabaseSync(target, { readOnly: true });
  try {
    assert.equal(copy.prepare("SELECT COUNT(*) AS count FROM runs").get().count, 1);
  } finally {
    copy.close();
  }

  const broken = join(root, "broken.db");
  await writeFile(broken, "not a database", "utf8");
  const brokenResult = await checkSqliteIntegrity(broken);
  assert.equal(brokenResult.ok, false);
  await assert.rejects(snapshotRuntimeDatabase(broken, join(root, "broken-snapshot.db")));
});
