import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createSmartWorkflows } from "../dist/service/smart-workflow.js";
import { createContinuousJob } from "../dist/shared/continuous.js";

const project = { name: "Project", path: "C:/example" };

function pausedJob() {
  const job = createContinuousJob("Ship the feature", {
    acceptance: "Both milestones pass review",
    milestones: [{ title: "First milestone" }, { title: "Second milestone" }],
  });
  job.milestones[0].state = "completed";
  job.milestones[0].evidence = "Implemented and reviewed.";
  job.milestones[1].state = "active";
  job.status = "paused";
  job.waitingReason = "Usage limit reached";
  return job;
}

function smartRun(job = pausedJob()) {
  return {
    id: "smart-run-1", workflowId: "smart-run-1", workflowName: "Smart workflow",
    definition: { id: "smart-run-1", name: "Smart workflow", description: "", steps: [] },
    folder: project, goal: job.goal, status: "interrupted",
    startedAt: "2026-12-10T09:00:00.000Z", currentIndex: 1, steps: [], revision: 1,
    smart: {
      access: "edit", context: "[]", settings: {}, freebuffDirective: "default",
      selection: {}, attempts: 0, orchestrator: { connector: "opencode", model: "fast", effort: "" },
      continuous: job,
    },
  };
}

function connector(id, ...models) {
  return {
    connector: id,
    catalog: {
      selected: models[0],
      models: models.map((model) => ({ id: model, name: model, available: true, online: false, efforts: ["low", "medium", "high"] })),
    },
  };
}

function service() {
  const requests = [];
  const published = [];
  let busy = false;
  const smart = createSmartWorkflows({
    runs: {
      hasActiveRun: () => busy,
      start(folder, request) {
        busy = true;
        requests.push({ ...request, folder });
        return String(requests.length);
      },
      async waitForRun(id) {
        await setImmediate();
        busy = false;
        return { status: "failed", events: [{ type: "error", text: "Usage limit reached" }] };
      },
      stop() {},
      runById: () => undefined,
    },
    async available() {
      return [
        connector("opencode", "fast"),
        connector("codex", "codex-max"),
        connector("freebuff", "Freebuff Pro"),
      ];
    },
    canStart: () => true,
    async save() { return true; },
    publish(run) { published.push(structuredClone(run)); },
    notify() {},
    notifyOrchestratorSwitch() {},
    async inspectChanges() { return "No changes."; },
  });
  return { smart, requests, published };
}

const waitFor = async (predicate) => {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await setImmediate();
  }
  assert.fail("The continuous workflow did not transition.");
};

test("adopting a continuous job restores milestone state without launching a run", () => {
  const { smart, requests, published } = service();
  smart.restore([smartRun()]);
  assert.equal(smart.find("smart-run-1").status, "interrupted");

  const job = pausedJob();
  job.milestones[1].attempts = 2;
  const id = smart.adoptContinuousJob("smart-run-1", job);
  assert.equal(id, "smart-run-1");
  const run = smart.find(id);
  assert.equal(run.status, "interrupted");
  assert.equal(run.smart.continuous.milestones[0].state, "completed");
  assert.equal(run.smart.continuous.milestones[1].state, "active");
  assert.equal(run.smart.continuous.milestones[1].attempts, 2);
  assert.equal(requests.length, 0, "adopting a checkpoint starts no provider run");
  assert.ok(published.length > 0, "the adopted state is published and saved");
});

test("adopting a continuous job refuses a running run and invalid state", () => {
  const { smart } = service();
  smart.restore([smartRun()]);
  const run = smart.find("smart-run-1");
  run.status = "running";
  assert.throws(() => smart.adoptContinuousJob("smart-run-1", pausedJob()), /Stop the workflow/);
  run.status = "interrupted";
  assert.throws(() => smart.adoptContinuousJob("smart-run-1", { version: 99 }), /invalid continuous job/);
  assert.throws(() => smart.adoptContinuousJob("missing-run", pausedJob()), /no longer recorded/);
});

test("an adopted continuous job can be resumed by the owner", async () => {
  const { smart, requests } = service();
  smart.restore([smartRun()]);
  smart.adoptContinuousJob("smart-run-1", pausedJob());
  smart.resume("smart-run-1");
  await waitFor(() => requests.length >= 1 && !smart.busy());
  assert.ok(requests.length >= 1, "resuming the adopted job starts the coordinator");
  assert.match(requests[0].prompt, /Continuous job/);
  assert.equal(smart.find("smart-run-1").smart.continuous.milestones[0].state, "completed",
    "the completed milestone stays complete after the resumed attempt fails on quota");
});
