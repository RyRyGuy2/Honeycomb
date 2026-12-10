import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWorkflowRunner } from "../dist/service/workflow-runner.js";
import { createWorkflowRunStore } from "../dist/service/workflow-runs.js";
import { continuousBudget, normalizeContinuousJob } from "../dist/shared/continuous.js";
import { validateWorkflow } from "../dist/shared/workflows.js";

const project = { name: "Example", path: process.cwd() };
const at = "2026-12-10T09:00:00.000Z";

function agent(overrides = {}) {
  return {
    id: "plan", kind: "agent", title: "Plan", providerId: "codex", model: "", effort: "", mode: "code",
    edit: false, prompt: "Plan the work.", inputs: [], output: "plan", timeoutMs: 300_000, ...overrides,
  };
}

function gate(overrides = {}) {
  return { id: "review", kind: "gate", title: "Review plan", feedbackStepId: "plan", maxRevisions: 1, ...overrides };
}

function workflow(overrides = {}) {
  return { id: "plan-and-build", name: "Plan and build", description: "", steps: [agent(), gate()], ...overrides };
}

function fakeRuns(options = {}) {
  const records = new Map();
  const waiters = new Map();
  const requests = [];
  let counter = 0;
  return {
    requests,
    start(folder, request) {
      if (options.refuseStart) throw new Error("The provider is not available.");
      const id = `run-${++counter}`;
      requests.push({ id, folder, request });
      records.set(id, {
        id, providerId: request.providerId, providerName: request.providerId, prompt: request.prompt,
        startedAt: at, status: "running", events: [], usage: {}, revision: 1,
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
    hasActiveRun: () => [...records.values()].some((run) => run.status === "running" || run.status === "stopping"),
    finish(runId, status, fields = {}) {
      const run = records.get(runId);
      assert.ok(run, `run ${runId} exists`);
      run.status = status;
      if (fields.usage) run.usage = fields.usage;
      if (fields.message) run.events.push({ type: "message", text: fields.message, runId, sequence: 1, at });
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

function savedRun(fields = {}) {
  return {
    id: "workflow-run-saved", workflowId: "plan-and-build", workflowName: "Plan and build",
    definition: validateWorkflow(workflow()), folder: project, status: "running", startedAt: at,
    currentIndex: 0, revision: 2,
    steps: [{ stepId: "plan", status: "running", startedAt: at }, { stepId: "review", status: "pending" }],
    ...fields,
  };
}

test("a run that was running when the app closed becomes interrupted and starts nothing", () => {
  const runs = fakeRuns();
  const runner = createWorkflowRunner({ runs });
  runner.restore([savedRun()]);
  const [restored] = runner.history();
  assert.equal(restored.status, "interrupted");
  assert.equal(restored.steps[0].status, "cancelled");
  assert.match(restored.error, /closed before the workflow finished/);
  assert.equal(runner.hasActiveRun(), false);
  assert.equal(runs.requests.length, 0, "no worker is launched again");
});

test("a pending human review gate waits again after a restart", () => {
  const runs = fakeRuns();
  const runner = createWorkflowRunner({ runs });
  runner.restore([savedRun({
    status: "waiting", currentIndex: 1, revision: 7,
    steps: [
      { stepId: "plan", status: "completed", runId: "run-old", startedAt: at, finishedAt: at },
      { stepId: "review", status: "waiting", startedAt: at },
    ],
  })]);
  const run = runner.find("workflow-run-saved");
  assert.equal(run.status, "waiting", "the gate holds no writer, so waiting again is safe");
  assert.equal(run.currentIndex, 1);
  assert.equal(runs.requests.length, 0);
  assert.ok(run.revision > 7, "the restart is recorded in the revision");
  runner.decide({ runId: run.id, decision: "approved" });
  return until(() => runner.find(run.id).status === "completed").then(() => {
    assert.equal(runner.find(run.id).steps[1].detail, "Approved.");
  });
});

test("only one restored gate waits at a time and the others stay interrupted", () => {
  const secure = createWorkflowRunner({ runs: fakeRuns() });
  const pending = savedRun({
    status: "waiting", currentIndex: 1,
    steps: [{ stepId: "plan", status: "completed", startedAt: at }, { stepId: "review", status: "waiting", startedAt: at }],
  });
  secure.restore([{ ...pending, id: "first" }, { ...pending, id: "second" }]);
  assert.equal(secure.find("first").status, "waiting");
  assert.equal(secure.find("second").status, "interrupted");
  assert.equal(secure.find("second").steps[1].status, "cancelled");
});

test("a retry after a rejection stays in the same logical step and keeps earlier work", async () => {
  const runs = fakeRuns();
  const runner = createWorkflowRunner({ runs });
  const id = runner.start(project, validateWorkflow(workflow()));
  await until(() => runs.requests.length === 1);
  runs.finish(runs.requests[0].id, "completed", { message: "First plan.", usage: { inputTokens: 12, outputTokens: 6 } });
  await until(() => runner.find(id).status === "waiting");
  runner.decide({ runId: id, decision: "rejected", feedback: "Add the test plan." });
  await until(() => runs.requests.length === 2, "the retry");
  assert.equal(runs.requests[1].request.prompt.includes("Add the test plan."), true);
  runs.finish(runs.requests[1].id, "completed", { message: "Second plan.", usage: { inputTokens: 18, outputTokens: 9 } });
  await until(() => runner.find(id).status === "waiting");
  const record = runner.find(id);
  assert.equal(record.steps.length, 2, "a retry never adds a step");
  assert.equal(record.currentIndex, 1);
  assert.deepEqual(record.steps[0].usage, { inputTokens: 30, outputTokens: 15 }, "usage counts once per attempt");
  assert.deepEqual(record.steps[1].revisions, 1);
  assert.ok((record.previousAttempts ?? []).some((step) => step.runId === "run-1"), "the first attempt stays visible");
});

test("a restored record with a bad shape is skipped and the good run beside it still loads", () => {
  const runner = createWorkflowRunner({ runs: fakeRuns() });
  runner.restore([{ id: "broken" }, savedRun({ status: "waiting", currentIndex: 1, steps: [
    { stepId: "plan", status: "completed", startedAt: at }, { stepId: "review", status: "waiting", startedAt: at },
  ] })]);
  assert.deepEqual(runner.history().map((run) => run.id), ["workflow-run-saved"]);
  assert.equal(runner.find("workflow-run-saved").status, "waiting");
});

test("a corrupt saved budget cannot remove the limits of a restored continuous job", () => {
  const job = normalizeContinuousJob({
    version: 1, status: "paused", goal: "Ship it", acceptance: "Tests pass", attempts: 7, elapsedMs: 90_000,
    milestones: [{ id: "m1", title: "First", acceptance: "Tests pass", state: "active", attempts: 3, evidence: "", tasks: ["step-1"] }],
    budget: { maxWorkerAttempts: "many", maxElapsedMs: -5, maxConsecutiveFailures: 0 },
    blockers: [], startedAt: at, updatedAt: at,
  });
  assert.ok(job);
  assert.equal(job.budget.maxWorkerAttempts, 20, "an invalid limit falls back to the default");
  assert.equal(job.budget.maxElapsedMs, 4 * 60 * 60_000);
  assert.equal(job.budget.maxConsecutiveFailures, 3);
  assert.equal(job.budget.maxUsd, undefined, "an absent limit stays absent");
  assert.equal(job.attempts, 7, "attempt counts survive the restart");
  assert.equal(job.milestones[0].attempts, 3);
  const budget = continuousBudget(job, Date.parse(at));
  assert.equal(budget.attemptsUsed, 7);
  assert.equal(budget.exhausted, false);
});

test("a valid saved budget keeps its own bounds", () => {
  const job = normalizeContinuousJob({
    version: 1, status: "active", goal: "Ship it", acceptance: "Tests pass",
    milestones: [{ id: "m1", title: "First", acceptance: "Tests pass", state: "active", attempts: 0, evidence: "", tasks: [] }],
    budget: { maxWorkerAttempts: 2, maxUsd: 0.5 },
    blockers: [], startedAt: at, updatedAt: at,
  });
  assert.equal(job.budget.maxWorkerAttempts, 2);
  assert.equal(job.budget.maxUsd, 0.5);
  assert.equal(job.budget.maxElapsedMs, undefined, "an absent time budget is not invented");
});

test("a corrupt run file is reported and a corrupt record does not hide the readable ones", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "honeycomb-recovery-"));
  const file = join(directory, "workflow-runs.json");
  const reports = [];
  const original = console.error;
  console.error = (...parts) => { reports.push(parts.join(" ")); };
  t.after(async () => {
    console.error = original;
    await rm(directory, { recursive: true, force: true });
  });

  const store = createWorkflowRunStore(() => file);
  await writeFile(file, JSON.stringify({ version: 1, runs: [savedRun(), { id: "broken" }] }));
  const loaded = await store.load();
  assert.deepEqual(loaded.map((run) => run.id), ["workflow-run-saved"]);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /Dropped 1 unreadable workflow run record/);

  await writeFile(file, "{not json");
  assert.deepEqual(await store.load(), []);
  assert.equal(reports.length, 2, "a corrupt file is reported too");
});
