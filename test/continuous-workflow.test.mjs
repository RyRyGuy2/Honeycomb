import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createSmartWorkflows } from "../dist/service/smart-workflow.js";
import { parseSmartSettings } from "../dist/service/smart-routing.js";
import { continuousBudget, createContinuousJob, parseContinuousRequest } from "../dist/shared/continuous.js";

const connector = (id, ...models) => ({
  connector: id, catalog: {
    selected: models[0],
    models: models.map((id) => ({ id, name: id, available: true, online: false, efforts: ["low", "medium", "high"] })),
  },
});
const catalog = [
  connector("opencode", "opencode-go/fast-flash"),
  connector("codex", "codex-max"),
  connector("freebuff", "Freebuff Pro"),
];
const task = (fields = {}) => ({
  action: "delegate", title: "Gather evidence", prompt: "Inspect the evidence", strength: "coding",
  mode: "chat", edit: false, model: "", effort: "", reason: "", inputs: [], ...fields,
});
const request = {
  goal: "Resolve the reported issue", access: "chat",
  orchestrator: { connector: "opencode", model: "opencode-go/fast-flash", effort: "" },
};
const project = { name: "Project", path: "C:/example" };
const worktree = { id: "shared", path: "C:/tree", state: "active" };
const milestones = [{ title: "First milestone" }, { title: "Second milestone" }];
const continuous = (fields = {}) => ({ acceptance: "Both acceptance criteria are verified", milestones, ...fields });

function service(replies, entries = catalog, slots = { allowed: true }) {
  const requests = [];
  const saved = [];
  const notifications = [];
  const history = new Map();
  let busy = false;
  const smart = createSmartWorkflows({
    runs: {
      hasActiveRun: () => busy,
      start(folder, request) {
        assert.equal(busy, false);
        busy = true;
        requests.push({ ...request, folder });
        return String(requests.length);
      },
      async waitForRun(id) {
        await setImmediate();
        busy = false;
        const reply = replies.shift();
        assert.ok(reply, "The workflow requested more provider runs than the scenario supplied.");
        const run = {
          status: "completed", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
          events: [{ type: "message", text: typeof reply === "string" ? reply : JSON.stringify(reply) }],
          ...reply?.run,
        };
        history.set(id, run);
        return run;
      },
      stop() {},
      runById: (id) => history.get(id),
    },
    async available() { return entries; },
    canStart: () => slots.allowed,
    async save(runs) { saved.push(structuredClone(runs)); return true; },
    publish() {},
    notify: ({ id }) => notifications.push(id),
    notifyOrchestratorSwitch() {},
    async inspectChanges() { return "modified app.ts"; },
  });
  return { smart, requests, saved, notifications };
}

async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await setImmediate();
  }
  assert.fail("The continuous workflow did not transition.");
}

test("validates and seeds an explicit continuous job", () => {
  assert.equal(parseContinuousRequest(undefined), undefined);
  assert.throws(() => parseContinuousRequest({ acceptance: "" }), /required/);
  assert.throws(() => parseContinuousRequest({ acceptance: "ok", extra: true }), /unsupported/);
  assert.throws(() => parseContinuousRequest({ acceptance: "ok", budget: { maxWorkerAttempts: 0 } }), /positive/);
  assert.deepEqual(parseContinuousRequest({ acceptance: "ok", milestones: ["A"], budget: { maxWorkerAttempts: 3 } }), {
    acceptance: "ok", milestones: [{ title: "A" }], budget: { maxWorkerAttempts: 3 },
  });
  const job = createContinuousJob("Ship it", { acceptance: "Works" });
  assert.equal(job.milestones.length, 1);
  assert.equal(job.milestones[0].state, "active");
  assert.equal(job.budget.maxWorkerAttempts, 20);
  assert.equal(continuousBudget(job).exhausted, false);
});

test("advances milestones and only finishes after reviewed evidence", async () => {
  const { smart, requests } = service([
    task({ mode: "code", edit: true, milestone: "m1", title: "Implement first" }), "First implemented",
    task({ mode: "code", edit: false, milestone: "m1", title: "Review first", inputs: ["step-1"] }), "First review passed",
    task({ mode: "code", edit: true, milestone: "m2", title: "Implement second" }), "Second implemented",
    task({ mode: "code", edit: false, milestone: "m2", title: "Review second", inputs: ["step-3"] }), "Second review passed",
    { action: "finish", reply: "Both milestones are reviewed." },
  ]);
  const id = smart.start({ ...request, access: "edit", continuous: continuous() }, project, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed");
  const run = smart.find(id);
  assert.equal(run.smart.continuous.status, "completed");
  assert.deepEqual(run.smart.continuous.milestones.map((milestone) => milestone.state), ["completed", "completed"]);
  assert.deepEqual(run.smart.continuous.milestones[0].tasks, ["step-1", "step-2"]);
  assert.match(run.smart.continuous.milestones[0].evidence, /First implemented/);
  assert.match(run.smart.continuous.milestones[0].evidence, /Reviewed the implementation/);
  assert.equal(run.smart.continuous.attempts, 4);
  assert.equal(run.smart.reply, "Both milestones are reviewed.");
  assert.match(requests[0].prompt, /Continuous job/);
  assert.match(requests[0].prompt, /First milestone/);
  assert.equal(run.smart.continuous.stopReason, "All milestones completed with reviewed evidence.");
});

test("repairs a premature finish instead of accepting an agent's claim", async () => {
  const { smart, requests } = service([
    { action: "finish", reply: "Done too early" },
    task({ mode: "code", edit: true, milestone: "m1" }), "Implemented",
    task({ mode: "code", edit: false, milestone: "m1", inputs: ["step-1"] }), "Reviewed",
    { action: "finish", reply: "Finished after review" },
  ]);
  const id = smart.start({ ...request, access: "edit", continuous: continuous({ milestones: [{ title: "Only milestone" }] }) },
    project, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.match(requests[1].prompt, /Do not finish yet/);
  assert.equal(smart.find(id).smart.reply, "Finished after review");
  assert.equal(smart.find(id).smart.continuous.prematureFinishes, 0);
});

test("keeps completed milestones across a provider limit and a replacement route", async () => {
  const { smart, requests } = service([
    task({ mode: "code", edit: true, milestone: "m1" }), "Implemented first",
    task({ mode: "code", edit: false, milestone: "m1", inputs: ["step-1"] }), "Reviewed first",
    task({ mode: "code", edit: true, milestone: "m2" }),
    { run: { status: "failed", worktree, events: [{ type: "error", text: "Usage limit reached" }] } },
    "Implemented second",
    task({ mode: "code", edit: false, milestone: "m2", inputs: ["step-4"] }), "Reviewed second",
    { action: "finish", reply: "Completed after rotating providers." },
  ]);
  const id = smart.start({ ...request, access: "edit", continuous: continuous() }, project, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  let run = smart.find(id);
  assert.equal(run.smart.continuous.status, "paused");
  assert.match(run.smart.pending.question, /ran out of usage/i);
  assert.equal(run.worktree.id, "shared");
  assert.deepEqual(run.smart.continuous.milestones.map((milestone) => milestone.state), ["completed", "active"]);
  assert.match(run.smart.continuous.waitingReason, /ran out of usage/i);

  smart.selectWorker(id, "codex", "codex-max", run.revision);
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  run = smart.find(id);
  assert.equal(requests[6].providerId, "codex");
  assert.equal(requests[6].worktreeId, "shared");
  assert.deepEqual(run.smart.continuous.milestones.map((milestone) => milestone.state), ["completed", "completed"]);
  assert.equal(run.smart.continuous.status, "completed");
});

test("interrupts on restart, preserves completed work, and resumes deliberately without replay", async () => {
  const first = service([
    task({ mode: "code", edit: true, milestone: "m1" }), "Implemented first",
    task({ mode: "code", edit: false, milestone: "m1", inputs: ["step-1"] }), "Reviewed first",
    task({ mode: "code", edit: true, milestone: "m2" }),
    { run: { status: "failed", worktree, events: [{ type: "error", text: "Usage limit reached" }] } },
  ]);
  const id = first.smart.start({ ...request, access: "edit", continuous: continuous() }, project, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => first.smart.find(id)?.status === "waiting" && !first.smart.busy());
  const saved = structuredClone(first.smart.find(id));
  saved.status = "running";
  delete saved.smart.pending;

  const second = service([
    task({ mode: "code", edit: true, milestone: "m2" }), "Implemented second after restart",
    task({ mode: "code", edit: false, milestone: "m2", inputs: ["step-4"] }), "Reviewed second after restart",
    { action: "finish", reply: "Recovered and reviewed." },
  ]);
  second.smart.restore([saved]);
  const restored = second.smart.find(id);
  assert.equal(restored.status, "interrupted");
  assert.equal(restored.smart.continuous.status, "interrupted");
  assert.deepEqual(restored.smart.continuous.milestones.map((milestone) => milestone.state), ["completed", "active"]);
  assert.match(restored.smart.continuous.waitingReason, /preserved/i);

  second.smart.resume(id);
  await waitFor(() => second.smart.find(id)?.status === "completed" && !second.smart.busy());
  assert.equal(second.requests.length, 5);
  assert.deepEqual(second.smart.find(id).smart.continuous.milestones[0].tasks, ["step-1", "step-2"]);
  assert.equal(second.smart.find(id).smart.reply, "Recovered and reviewed.");
});

test("stops at an exhausted attempt budget and continues only on a deliberate reply", async () => {
  const { smart, requests } = service([
    task({ mode: "code", edit: true, milestone: "m1" }), "Implemented",
    task({ mode: "code", edit: false, milestone: "m1", inputs: ["step-1"] }), "Reviewed",
    { action: "finish", reply: "Completed after the budget extension." },
  ]);
  const id = smart.start({ ...request, access: "edit", continuous: continuous({ milestones: [{ title: "Only milestone" }], budget: { maxWorkerAttempts: 1 } }) },
    project, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  const run = smart.find(id);
  assert.equal(run.smart.continuous.status, "budget-exhausted");
  assert.match(run.smart.pending.question, /worker attempt budget spent/);
  assert.equal(run.smart.continuous.milestones[0].state, "implemented");
  assert.equal(requests.length, 2);

  await smart.answer(id, "Continue with a small extension.");
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  assert.equal(smart.find(id).smart.continuous.status, "completed");
  assert.equal(requests.length, 5);
});

test("reviews, revises after a failed review, then accepts the milestone", async () => {
  const { smart, requests } = service([
    task({ mode: "code", edit: true, milestone: "m1", title: "Implement" }), "Implemented",
    task({ mode: "code", edit: false, milestone: "m1", title: "Review", inputs: ["step-1"] }),
    { run: { status: "failed", events: [{ type: "error", text: "Two assertions failed." }] } },
    task({ mode: "code", edit: true, milestone: "m1", title: "Revise", inputs: ["step-2"] }), "Fixed the assertions",
    task({ mode: "code", edit: false, milestone: "m1", title: "Re-review", inputs: ["step-3"] }), "All assertions pass",
    { action: "finish", reply: "Reviewed after revision." },
  ]);
  const id = smart.start({ ...request, access: "edit", continuous: continuous({ milestones: [{ title: "Only milestone" }] }) },
    project, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  const milestone = smart.find(id).smart.continuous.milestones[0];
  assert.equal(milestone.state, "completed");
  assert.match(milestone.evidence, /Two assertions failed/);
  assert.match(milestone.evidence, /All assertions pass/);
  assert.equal(smart.find(id).smart.continuous.consecutiveFailures, 0);
  assert.equal(requests.length, 9);
});

test("does not treat unknown cost as zero when a cost budget is configured", async () => {
  const unknownUsage = {
    ...task({ mode: "code", edit: true, milestone: "m1" }),
    run: { usage: { inputTokens: 10, outputTokens: 5 } },
  };
  const { smart, requests } = service([unknownUsage]);
  const id = smart.start({ ...request, access: "edit", continuous: continuous({ milestones: [{ title: "Only milestone" }], budget: { maxUsd: 1 } }) },
    project, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  const run = smart.find(id);
  assert.equal(run.smart.continuous.status, "budget-exhausted");
  assert.match(run.smart.pending.question, /cost budget cannot be verified/);
  assert.equal(requests.length, 1);
});

test("detects a repeated task that makes no milestone progress", async () => {
  const repeated = task({ mode: "code", edit: true, milestone: "m1", title: "Same task", prompt: "Do the same thing" });
  const { smart, requests } = service([repeated, "Implemented", repeated]);
  const id = smart.start({ ...request, access: "edit", continuous: continuous({ milestones: [{ title: "Only milestone" }] }) },
    project, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  const run = smart.find(id);
  assert.equal(run.smart.continuous.status, "blocked");
  assert.match(run.smart.pending.question, /repeated the same task/);
  assert.equal(requests.length, 3);
});

test("stopping parks the job and starts no further provider run", async () => {
  const { smart, requests } = service([
    task({ mode: "code", edit: true, milestone: "m1" }),
    { run: { status: "failed", worktree, events: [{ type: "error", text: "Usage limit reached" }] } },
  ]);
  const id = smart.start({ ...request, access: "edit", continuous: continuous() }, project, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  await smart.stop(id);
  const run = smart.find(id);
  assert.equal(run.status, "cancelled");
  assert.equal(run.smart.continuous.status, "paused");
  assert.equal(run.smart.continuous.stopReason, "Stopped by the owner.");
  const count = requests.length;
  for (let i = 0; i < 5; i++) await setImmediate();
  assert.equal(requests.length, count);
  assert.equal(smart.busy(), false);
});

test("a continuous job parks once when the saved route chain is empty", async () => {
  const policy = {
    schemaVersion: 1, id: "default", revision: 1, name: "P",
    workerRoutes: ["opencode/opencode-go/fast-flash"], coordinatorRoutes: ["opencode/opencode-go/fast-flash"],
    fallback: "cross-model", allowedBilling: ["free", "included", "metered", "unknown"],
  };
  const { smart, requests } = service([
    task(),
    { run: { status: "failed", events: [{ type: "error", text: "Free usage limit reached." }] } },
  ]);
  const settings = parseSmartSettings({ agentControl: 2, routingPolicy: policy });
  const id = smart.start({ ...request, access: "edit", continuous: continuous() }, project, "[]", settings);
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  assert.equal(requests.length, 2, "one coordinator run and one worker attempt, then no launch");
  assert.equal(smart.find(id).steps.length, 1);
  assert.match(smart.find(id).smart.pending.question, /Every route the saved policy/);
});
