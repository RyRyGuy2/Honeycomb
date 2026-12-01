import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCheckpointStore } from "../dist/service/checkpoints.js";
import {
  checkpointContinuationSource, checkpointFromRun, checkpointMarkdown, redactSecrets, validateCheckpoint,
} from "../dist/shared/checkpoints.js";

const project = { name: "Example", path: "C:/project" };

function finishedRun(overrides = {}) {
  const base = {
    id: "run-codex",
    providerId: "codex",
    providerName: "Codex",
    folder: project,
    mode: "code",
    edit: true,
    worktree: { id: "wt-1", branch: "honeycomb/edit-abcd1234", path: "C:/project/wt", baseCommit: "abcdef1234567890", state: "active" },
    diff: { baseCommit: "abcdef1234567890", files: [
      { path: "src/app.ts", status: "modified", patch: "+changed" },
      { path: "src/new.ts", status: "added", patch: "+created" },
    ] },
    prompt: "Implement the fallback project context provider.",
    startedAt: "2026-01-01T12:00:00.000Z",
    finishedAt: "2026-01-01T12:05:00.000Z",
    status: "completed",
    usage: {},
    revision: 6,
    events: [
      { type: "notice", text: "Editing in honeycomb/edit-abcd1234.", runId: "run-codex", sequence: 1, at: "2026-01-01T12:00:00.000Z" },
      { type: "message", text: "Added the provider.\nMore detail.", runId: "run-codex", sequence: 2, at: "2026-01-01T12:01:00.000Z" },
      { type: "test_result", text: "npm test — 4 passing", passed: true, runId: "run-codex", sequence: 3, at: "2026-01-01T12:02:00.000Z" },
      { type: "finished", status: "completed", text: "Run completed.", runId: "run-codex", sequence: 4, at: "2026-01-01T12:05:00.000Z" },
    ],
  };
  return { ...base, ...overrides };
}

test("a checkpoint records recoverable task state without another model call", () => {
  const checkpoint = checkpointFromRun(finishedRun(), "Build the fallback project context provider.", "2026-01-01T12:06:00.000Z");
  assert.equal(checkpoint.version, 1);
  assert.equal(checkpoint.status, "completed");
  assert.equal(checkpoint.goal, "Build the fallback project context provider.");
  assert.equal(checkpoint.changedFiles.length, 2);
  assert.deepEqual(checkpoint.tests, [{ passed: true, text: "npm test — 4 passing" }]);
  assert.equal(checkpoint.worktree.id, "wt-1");
  assert.equal(checkpoint.lastEvent.type, "finished");
  assert.equal(checkpoint.pending.length, 0);
  assert.equal(checkpoint.quota, undefined);
});

test("a failed run keeps blockers, observed limits and pending work", () => {
  const checkpoint = checkpointFromRun(finishedRun({
    status: "failed",
    events: [
      { type: "error", text: "The model returned 429 rate limit reached.", runId: "run-codex", sequence: 1, at: "2026-01-01T12:03:00.000Z" },
      { type: "finished", status: "failed", text: "Run failed.", runId: "run-codex", sequence: 2, at: "2026-01-01T12:05:00.000Z" },
    ],
  }), "Goal");
  assert.equal(checkpoint.status, "failed");
  assert.match(checkpoint.blockers[0], /429/);
  assert.equal(checkpoint.quota.observed, true);
  assert.match(checkpoint.quota.message, /rate limit/);
  assert.match(checkpoint.pending[0], /partial changes/i);
  // An unknown or exhausted limit is recorded as observed, never as unlimited.
  assert.equal(checkpointContinuationSource(checkpoint).status, "failed");
});

test("Markdown export is readable and redacts credential shapes", () => {
  const checkpoint = checkpointFromRun(finishedRun({
    status: "failed",
    events: [
      { type: "error", text: "OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwx failed; Authorization: Bearer abcdefghijklmnopqrstuvwx1234", runId: "run-codex", sequence: 1, at: "2026-01-01T12:03:00.000Z" },
    ],
  }), "Goal with a token ghp_abcdefghijklmnopqrstuvwx in text");
  const markdown = checkpointMarkdown(checkpoint);
  assert.match(markdown, /^# Handoff: Implement the fallback project context provider\./m);
  assert.match(markdown, /## Completed work/);
  assert.match(markdown, /## Changed files/);
  assert.match(markdown, /## Tests/);
  assert.match(markdown, /## Blockers/);
  assert.match(markdown, /## Resume/);
  assert.doesNotMatch(markdown, /sk-abcdefghijklmnopqrstuvwx/);
  assert.doesNotMatch(markdown, /abcdefghijklmnopqrstuvwx1234/);
  assert.doesNotMatch(markdown, /ghp_abcdefghijklmnopqrstuvwx/);
  assert.match(markdown, /\[redacted\]/);
  assert.equal(redactSecrets("password=hunter2secret"), "password=[redacted]");
});

test("imported checkpoints are versioned, bounded and redacted", () => {
  const checkpoint = checkpointFromRun(finishedRun(), "Use sk-abcdefghijklmnopqrstuvwx to call the API");
  const clone = JSON.parse(JSON.stringify(checkpoint));
  const validated = validateCheckpoint(clone);
  assert.doesNotMatch(validated.goal, /sk-abcdefghijklmnopqrstuvwx/);
  assert.match(validated.goal, /\[redacted\]/);
  assert.throws(() => validateCheckpoint({ ...clone, version: 2 }), /unsupported version/);
  assert.throws(() => validateCheckpoint({ ...clone, status: "unknown" }), /invalid status/);
  assert.throws(() => validateCheckpoint({ ...clone, id: "" }), /missing its identity/);
  const long = validateCheckpoint({ ...clone, completed: ["x".repeat(10_000)] });
  assert.ok(long.completed[0].length <= 500);
});

test("the checkpoint store round-trips, marks interrupted tasks and exports Markdown", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-checkpoint-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createCheckpointStore(() => join(root, "checkpoints.json"));
  const active = checkpointFromRun(finishedRun({ id: "run-active", status: "running", finishedAt: undefined }), "Active goal");
  const done = checkpointFromRun(finishedRun({ id: "run-done" }), "Completed goal", "2026-01-02T00:00:00.000Z");
  await store.save(active);
  await store.save(done);
  assert.deepEqual((await store.list()).map((entry) => entry.id).sort(), ["run-active", "run-done"]);

  // Saving the same run replaces its record instead of duplicating it.
  const second = checkpointFromRun(finishedRun({ id: "run-done", prompt: "Second task" }), "Second goal", "2026-01-03T00:00:00.000Z");
  await store.save(second);
  assert.equal((await store.list()).length, 2);
  assert.equal((await store.find("run-done")).goal, "Second goal");

  assert.equal(await store.markInterrupted("2026-01-04T00:00:00.000Z"), 1);
  const interrupted = await store.find(active.id);
  assert.equal(interrupted.status, "interrupted");
  assert.match(interrupted.pending.at(-1), /app closed/);

  assert.match(await store.exportMarkdown(done.id), /Second goal/);
  assert.equal(await store.exportMarkdown("missing"), undefined);
  await store.flush();
});

test("a corrupt checkpoint file is ignored instead of blocking the app", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-checkpoint-bad-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = join(root, "checkpoints.json");
  await writeFile(filename, "not json");
  const store = createCheckpointStore(() => filename);
  assert.deepEqual(await store.list(), []);
  assert.equal(await store.markInterrupted(), 0);
});
