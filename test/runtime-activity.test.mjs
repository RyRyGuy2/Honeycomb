import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { activityFromRunEvent } from "../dist/runtime/executor.js";
import { createRuntimeService } from "../dist/runtime/service.js";
import { MAX_STORED_ACTIVITY, RuntimeStore } from "../dist/runtime/store.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

const baseConfig = {
  revision: 1,
  maxConcurrentAssignments: 2,
  maxAssignmentsPerRun: 4,
  maxAttemptsPerAssignment: 1,
  leaseMs: 5_000,
  externalClaimWindowMs: 0,
  budgets: [],
};

async function serviceFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-activity-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const store = new RuntimeStore(join(root, "runtime.db"));
  const config = {
    ...baseConfig,
    allowedProjects: [project],
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true }],
    coordinatorRoutes: ["codex/codex-max"],
    workerRoutes: ["codex/codex-max"],
    ...options.config,
  };
  const service = createRuntimeService({
    store, config: () => config, executor: options.executor,
    worktrees: { create: async () => ({ id: "worktree-1", path: root, branch: "honeycomb/test", baseCommit: "base" }) },
  });
  t.after(async () => {
    await service.shutdown().catch(() => undefined);
    await sleep(10);
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const { projectId } = await service.scopeProject("owner", project);
  return { root, project, store, config, service, projectId };
}

test("activityFromRunEvent keeps tool detail and drops message and usage events", () => {
  const base = { runId: "run-1", sequence: 1, at: "2026-01-01T00:00:00.000Z" };
  assert.equal(activityFromRunEvent({ ...base, type: "message", text: "streamed text" }), undefined);
  assert.equal(activityFromRunEvent({ ...base, type: "usage", inputTokens: 5 }), undefined);
  const tool = activityFromRunEvent({
    ...base, type: "tool_call", text: "Read file", tool: "read", state: "started", detail: "README.md",
  });
  assert.deepEqual(tool, {
    kind: "tool_call", text: "Read file", at: base.at, state: "started", tool: "read", detail: "README.md",
  });
  const plain = activityFromRunEvent({ ...base, type: "notice", text: "Working in a worktree." });
  assert.deepEqual(plain, { kind: "notice", text: "Working in a worktree.", at: base.at });
});

test("native executor activity is stored with run, assignment and attempt identity and safe text", async (t) => {
  const oversized = "x".repeat(4_000);
  const { service, projectId } = await serviceFixture(t, {
    executor: {
      async plan(input) {
        input.onEvent?.({ kind: "started", text: "Planning \x1b[31mnow\x1b[0m\u0007." });
        input.onEvent?.({ kind: "message", text: "streamed answer text is not activity" });
        return {
          summary: "One step.",
          assignments: [{ title: "Answer", goal: "Reply OK.", acceptance: "The reply is OK.",
            dependsOn: [], capabilities: ["read"] }],
        };
      },
      async run(input) {
        assert.equal(typeof input.onEvent, "function");
        input.onEvent?.({ kind: "started", text: "Starting Codex." });
        input.onEvent?.({ kind: "tool_call", text: "Codex command started.", tool: "command",
          state: "started", detail: "npm test" });
        input.onEvent?.({ kind: "tool_call", text: "Long output", state: "bogus", detail: oversized });
        input.onEvent?.({ kind: "tool_result", text: "Codex command finished.", state: "completed" });
        input.onEvent?.({ kind: "error", text: "\x1b[31mBoom\x1b[0m\u0007" });
        return { status: "completed", text: "OK" };
      },
    },
  });
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: "Reply OK.", prompt: "Reply OK.", requestId: "activity-1",
  });
  const run = await waitFor(async () => {
    const current = await service.get({ ownerId: "owner" }, { runId: started.run.id, eventLimit: 200 });
    return current?.status === "completed" ? current : undefined;
  }, "the run to complete");

  // A second run's events must stay separate.
  const other = await service.startRun({
    ownerId: "owner", projectId, goal: "Other.", prompt: "Other.", requestId: "activity-2",
  });
  await waitFor(async () => (await service.get({ ownerId: "owner" }, { runId: other.run.id }))?.status === "completed",
    "the second run to complete");

  const events = run.events;
  const activities = events.filter((event) => event.type === "activity");
  const attemptId = run.assignments[0].attempts[0].id;
  const assignmentId = run.assignments[0].id;

  const planning = activities.map((event) => event.data).filter((data) => data.phase === "planning");
  assert.ok(planning.length >= 1, "planning activity is recorded");
  assert.equal(planning[0].connector, "codex");
  assert.equal(planning[0].model, "codex-max");
  assert.equal(planning[0].text, "Planning now.");

  const attempt = activities.map((event) => event.data).filter((data) => data.phase === "attempt");
  assert.ok(attempt.length >= 5, "attempt activity is recorded");
  for (const data of attempt) {
    assert.equal(data.attemptId, attemptId);
    assert.equal(data.assignmentId, assignmentId);
    assert.equal(data.connector, "codex");
    assert.equal(data.model, "codex-max");
  }
  const toolCall = attempt.find((data) => data.kind === "tool_call" && data.tool === "command");
  assert.equal(toolCall.state, "started");
  assert.equal(toolCall.detail, "npm test");
  const bogus = attempt.find((data) => data.text === "Long output");
  assert.equal(bogus.state, undefined, "unknown tool state is not stored");
  assert.ok(bogus.detail.endsWith("[truncated]"), "oversized detail is capped");
  assert.ok(bogus.detail.length <= 520);
  const error = attempt.find((data) => data.kind === "error");
  assert.equal(error.text, "Boom");
  assert.ok(!activities.some((event) => event.data.kind === "message"), "message events are not activity");
  assert.ok(!events.some((event) => event.type === "activity" && String(event.data.text).includes("streamed answer text")));

  // Cursor retrieval returns activity in order and never includes another run.
  const page = await service.get({ ownerId: "owner" }, { runId: run.runId, eventsAfter: 0, eventLimit: 200 });
  const cursor = Math.floor(page.nextEventCursor / 2);
  const after = await service.get({ ownerId: "owner" }, { runId: run.runId, eventsAfter: cursor, eventLimit: 200 });
  assert.ok(after.events.every((event) => event.sequence > cursor));
  assert.ok(after.events.some((event) => event.type === "activity"));
  assert.ok(after.events.every((event) => event.data.attemptId !== run.assignments[0].attempts[0].id ||
    event.type !== "activity" || event.data.phase !== "attempt" || event.data.attemptId === attemptId));
  const otherView = await service.get({ ownerId: "owner" }, { runId: other.run.id, eventLimit: 200 });
  const otherAttemptId = otherView.assignments[0].attempts[0].id;
  assert.notEqual(otherAttemptId, attemptId);
  assert.ok(otherView.events.some((event) => event.type === "activity" && event.data.attemptId === otherAttemptId));
  assert.ok(!otherView.events.some((event) => event.type === "activity" && event.data.attemptId === attemptId));
});

test("stored activity is capped per run with one truncation marker", async (t) => {
  const { root, store } = await serviceFixture(t, {
    executor: { async plan() { return { summary: "none", assignments: [] }; }, async run() { return { status: "completed", text: "" }; } },
  });
  const created = store.createRun({
    id: "run-cap", ownerId: "owner", projectId: "project", projectPath: root,
    goal: "Cap.", prompt: "Cap.", requestId: "cap-1", inputHash: "cap-1", configRevision: 1,
  });
  for (let index = 0; index <= MAX_STORED_ACTIVITY + 4; index++) {
    store.insertActivity(created.run.id, { kind: "tool_call", text: `step ${index}`, phase: "attempt" });
  }
  assert.equal(store.activityCount(created.run.id), MAX_STORED_ACTIVITY);
  const events = store.events(created.run.id, 0, 500);
  const markers = events.filter((event) => event.type === "activity-truncated");
  assert.equal(markers.length, 1, "one truncation marker is recorded");
  assert.match(markers[0].data.text, /Older connector activity was dropped/);
  const activity = events.filter((event) => event.type === "activity");
  assert.equal(activity.length, MAX_STORED_ACTIVITY);
  assert.equal(activity[0].data.text, "step 5", "the oldest activity entries are dropped first");
  assert.equal(activity.at(-1).data.text, `step ${MAX_STORED_ACTIVITY + 4}`);
  const sequences = activity.map((event) => event.sequence);
  assert.deepEqual([...sequences].sort((left, right) => left - right), sequences, "order is preserved");
});

test("the runtime view renders live activity as plain text with a truncation note", async () => {
  const source = await readFile(new URL("../dist/renderer/runtime-view.js", import.meta.url), "utf8");
  assert.match(source, /Live activity/);
  assert.match(source, /activity-truncated/);
  assert.match(source, /Older connector activity was dropped/);
  assert.ok(!source.includes("innerHTML"), "runtime activity is rendered without HTML injection");
});
