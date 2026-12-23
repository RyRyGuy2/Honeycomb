import assert from "node:assert/strict";
import { test } from "node:test";
import { STOP_TIMEOUT_REASON } from "../dist/service/route-handoff.js";
import { createWorkflowRunner } from "../dist/service/workflow-runner.js";
import { validateWorkflow } from "../dist/shared/workflows.js";

const project = { name: "Example", path: "C:/example" };
const worktree = {
  id: "shared", branch: "honeycomb/edit-1", path: "C:/tree", baseCommit: "abcdef1234", state: "active",
};

function agent(overrides = {}) {
  return {
    id: "plan", kind: "agent", title: "Plan", providerId: "codex", model: "", effort: "", mode: "code",
    edit: false, prompt: "Plan the work.", inputs: [], output: "plan", timeoutMs: 300_000, ...overrides,
  };
}

function fakeRuns() {
  const records = new Map();
  const waiters = new Map();
  const requests = [];
  let counter = 0;
  return {
    requests,
    records,
    start(folder, request) {
      const id = `run-${++counter}`;
      requests.push({ id, folder, request });
      records.set(id, {
        id, providerId: request.providerId, providerName: request.providerId, prompt: request.prompt,
        startedAt: new Date().toISOString(), status: "running", events: [], usage: {}, revision: 1,
      });
      return id;
    },
    stop(runId) {
      const run = records.get(runId);
      if (!run) return;
      run.status = "cancelled";
      const resolve = waiters.get(runId);
      waiters.delete(runId);
      resolve?.(run);
    },
    runById: (runId) => records.get(runId),
    waitForRun(runId) {
      const run = records.get(runId);
      if (!run) return Promise.reject(new Error("missing run"));
      if (run.status !== "running" && run.status !== "stopping") return Promise.resolve(run);
      return new Promise((resolve) => waiters.set(runId, resolve));
    },
    hasActiveRun() {
      return [...records.values()].some((run) => run.status === "running" || run.status === "stopping");
    },
    finish(runId, status, fields = {}) {
      const run = records.get(runId);
      assert.ok(run, `run ${runId} exists`);
      run.status = status;
      if (fields.usage) run.usage = fields.usage;
      if (fields.worktree) run.worktree = { ...fields.worktree };
      for (const text of fields.errors ?? []) {
        run.events.push({ type: "error", text, runId, sequence: run.events.length + 1, at: new Date().toISOString() });
      }
      if (fields.message) {
        run.events.push({ type: "message", text: fields.message, runId, sequence: run.events.length + 1, at: new Date().toISOString() });
      }
      const resolve = waiters.get(runId);
      waiters.delete(runId);
      resolve?.(run);
      return run;
    },
  };
}

async function until(check, label = "condition") {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function editingWorkflow() {
  return validateWorkflow({
    id: "build-and-review", name: "Build and review", description: "",
    steps: [
      agent({ id: "build", title: "Build", providerId: "opencode", mode: "code", edit: true, prompt: "Build the change.", output: "build" }),
      agent({ id: "review", title: "Review", providerId: "codex", mode: "code", inputs: ["build"], prompt: "Review the change.", output: "review" }),
    ],
  });
}

function readOnlyWorkflow() {
  return validateWorkflow({ id: "plan-and-review", name: "Plan and review", description: "", steps: [agent(), agent({ id: "check", inputs: ["plan"] })] });
}

async function parkWorkflow(runner, runs, definition = editingWorkflow()) {
  const runId = runner.start(project, definition, "Do the work");
  await until(() => runs.requests.length === 1, "the first provider run");
  runs.finish(runs.requests[0].id, "failed", {
    errors: ["The model returned 429 rate limit reached."], worktree,
  });
  await until(() => runner.find(runId)?.status === "waiting", "the parked workflow");
  return runId;
}

test("a quota failure parks the step, keeps the worktree and starts no replay", async () => {
  const runs = fakeRuns();
  const runner = createWorkflowRunner({ runs });
  const runId = await parkWorkflow(runner, runs);
  const run = runner.find(runId);
  assert.equal(run.status, "waiting");
  assert.equal(run.finishedAt, undefined);
  assert.equal(run.error, undefined);
  assert.equal(run.steps[0].status, "waiting");
  assert.match(run.steps[0].detail, /Usage limit reached/);
  assert.match(run.steps[0].detail, /429 rate limit/);
  assert.equal(run.worktree.id, "shared", "the partial worktree is kept");
  assert.equal(run.handoff.phase, "parked");
  assert.equal(run.handoff.currentRouteId, "opencode/default");
  assert.match(run.handoff.reason, /429 rate limit/);
  assert.deepEqual(run.handoff.attempts.map((attempt) => attempt.runId), ["run-1"]);
  assert.equal(runs.requests.length, 1, "no provider launch happens while parked");
});

test("a non-quota step failure still fails the workflow exactly as before", async () => {
  const runs = fakeRuns();
  const runner = createWorkflowRunner({ runs });
  const runId = runner.start(project, readOnlyWorkflow());
  await until(() => runs.requests.length === 1);
  runs.finish(runs.requests[0].id, "failed", { errors: ["The connector crashed."] });
  await until(() => runner.find(runId).status === "failed");
  const run = runner.find(runId);
  assert.equal(run.steps[0].status, "failed");
  assert.match(run.steps[0].detail, /connector crashed/);
  assert.match(run.error, /Plan/);
  assert.equal(run.handoff, undefined);
  assert.equal(run.worktree, undefined);
  assert.equal(runs.requests.length, 1, "a non-quota failure is not retried");
});

test("a parked step continues on a chosen route in the same worktree and finishes the workflow", async () => {
  const runs = fakeRuns();
  const checkpointCalls = [];
  const runner = createWorkflowRunner({
    runs,
    checkpoint: async ({ runId, stepId }) => {
      checkpointCalls.push({ runId, stepId, launchesAtThatTime: runs.requests.length });
      return "checkpoint-1";
    },
    handoffTiming: { pollIntervalMs: 1, waitTimeoutMs: 50 },
  });
  const runId = await parkWorkflow(runner, runs);
  const result = await runner.continueWithRoute({ runId, providerId: "codex", model: "gpt-5" });
  assert.equal(result.status, "running");
  assert.equal(checkpointCalls.length, 1);
  assert.equal(checkpointCalls[0].stepId, "build");
  assert.equal(checkpointCalls[0].launchesAtThatTime, 1, "the checkpoint is taken before the new launch");
  assert.equal(runs.requests.length, 2, "one new provider run starts on the chosen route");
  const continued = runs.requests[1].request;
  assert.equal(continued.providerId, "codex");
  assert.equal(continued.modelOverride, "gpt-5");
  assert.equal(continued.worktreeId, "shared");
  assert.equal(continued.edit, true);
  assert.equal(continued.workflowRunId, runId);
  assert.match(continued.prompt, /Build the change\./);
  assert.match(continued.prompt, /Previous failure:/);
  assert.match(continued.prompt, /429 rate limit/);
  assert.doesNotMatch(continued.prompt, /Plan the work\./, "the next step is not run early");

  const run = runner.find(runId);
  assert.equal(run.status, "running");
  assert.equal(run.steps[0].runId, "run-2");
  assert.equal(run.handoff.phase, "running");
  assert.equal(run.handoff.checkpoint, "checkpoint-1");
  assert.equal(run.handoff.currentRouteId, "codex/gpt-5");
  assert.deepEqual(run.handoff.attempts.map((attempt) => attempt.runId), ["run-1", "run-2"]);

  runs.finish("run-2", "completed", { message: "Built the change.", worktree });
  await until(() => runs.requests.length === 3, "the review step");
  const review = runs.requests[2].request;
  assert.equal(review.providerId, "codex");
  assert.equal(review.edit, undefined);
  assert.equal(review.worktreeId, "shared");
  assert.match(review.prompt, /Built the change\./);
  runs.finish("run-3", "completed", { message: "Looks good." });
  await until(() => runner.find(runId).status === "completed", "workflow completion");
  const done = runner.find(runId);
  assert.equal(done.steps[0].status, "completed");
  assert.equal(done.steps[1].status, "completed");
  assert.equal(done.worktree.id, "shared");
  assert.equal(done.handoff, undefined, "the completed handoff record is cleared");
});

test("continue rejects a route that cannot safely run the parked step", async () => {
  const runs = fakeRuns();
  const runner = createWorkflowRunner({ runs });
  const runId = await parkWorkflow(runner, runs);
  await assert.rejects(runner.continueWithRoute({ runId, providerId: "freebuff" }), /Choose a CLI connector/);
  await assert.rejects(runner.continueWithRoute({ runId, providerId: "unknown" }), /Choose a CLI connector/);
  await assert.rejects(runner.continueWithRoute({ runId, providerId: "codex", model: "x".repeat(201) }), /Invalid model/);
  await assert.rejects(runner.continueWithRoute({ runId: "missing", providerId: "codex" }), /no longer recorded/);
  assert.equal(runs.requests.length, 1, "no invalid route starts a provider");

  const readRuns = fakeRuns();
  const readRunner = createWorkflowRunner({ runs: readRuns });
  const readId = await parkWorkflow(readRunner, readRuns, readOnlyWorkflow());
  await assert.rejects(readRunner.continueWithRoute({ runId: readId, providerId: "cline" }), /editing tasks only/);
  assert.equal(readRuns.requests.length, 1);

  const editRuns = fakeRuns();
  const editRunner = createWorkflowRunner({ runs: editRuns });
  const editId = await parkWorkflow(editRunner, editRuns);
  await assert.rejects(editRunner.continueWithRoute({ runId: editId, providerId: "clixad" }), /can edit in the worktree/);
  assert.equal(editRuns.requests.length, 1);
  await editRunner.stop(editId);

  await runner.stop(runId);

  // A live switch is not accepted when the workflow is not parked.
  const liveRuns = fakeRuns();
  const liveRunner = createWorkflowRunner({ runs: liveRuns });
  const liveId = liveRunner.start(project, readOnlyWorkflow());
  await until(() => liveRuns.requests.length === 1);
  await assert.rejects(liveRunner.continueWithRoute({ runId: liveId, providerId: "codex" }), /not parked/);
  await liveRunner.stop(liveId);
});

test("stopping a parked workflow cancels it and keeps the preserved worktree", async () => {
  const runs = fakeRuns();
  const runner = createWorkflowRunner({ runs });
  const runId = await parkWorkflow(runner, runs);
  await runner.stop(runId);
  const run = runner.find(runId);
  assert.equal(run.status, "cancelled");
  assert.ok(run.finishedAt);
  assert.equal(run.steps[0].status, "cancelled");
  assert.equal(run.worktree.id, "shared");
  assert.equal(runner.hasActiveRun(), false);
  assert.equal(runs.requests.length, 1);
  await assert.rejects(runner.continueWithRoute({ runId, providerId: "codex" }), /not parked/);
});

test("a restart keeps a parked workflow waiting without a launch and can still continue", async () => {
  const firstRuns = fakeRuns();
  const first = createWorkflowRunner({ runs: firstRuns });
  const runId = await parkWorkflow(first, firstRuns);
  const saved = JSON.parse(JSON.stringify(first.history()));

  const secondRuns = fakeRuns();
  const second = createWorkflowRunner({ runs: secondRuns });
  second.restore(saved);
  const restored = second.find(runId);
  assert.equal(restored.status, "waiting");
  assert.equal(restored.steps[0].status, "waiting");
  assert.equal(restored.handoff.phase, "parked");
  assert.equal(restored.worktree.id, "shared");
  assert.equal(secondRuns.requests.length, 0, "a restart never replays the provider launch");

  const result = await second.continueWithRoute({ runId, providerId: "codex", model: "gpt-5" });
  assert.equal(result.status, "running");
  assert.equal(secondRuns.requests.length, 1);
  assert.equal(secondRuns.requests[0].request.worktreeId, "shared");
  await second.stop(runId);
});

test("a switch whose old writer cannot be confirmed parks without starting a second writer", async () => {
  const runs = fakeRuns();
  const runner = createWorkflowRunner({ runs, handoffTiming: { pollIntervalMs: 1, waitTimeoutMs: 5 } });
  const runId = await parkWorkflow(runner, runs);
  runs.records.get("run-1").status = "running";
  runs.hasActiveRun = () => false;
  const result = await runner.continueWithRoute({ runId, providerId: "codex" });
  assert.equal(result.status, "parked");
  assert.equal(result.reason, STOP_TIMEOUT_REASON);
  assert.equal(runs.requests.length, 1, "no second writer is started");
  const run = runner.find(runId);
  assert.equal(run.status, "waiting");
  assert.equal(run.steps[0].status, "waiting");
  assert.equal(run.handoff.phase, "parked");
  assert.match(run.handoff.reason, /did not confirm/);
  await runner.stop(runId);
});
