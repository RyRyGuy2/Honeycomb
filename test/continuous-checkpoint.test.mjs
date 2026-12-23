import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createCheckpointStore } from "../dist/service/checkpoints.js";
import { parseSmartSettings } from "../dist/service/smart-routing.js";
import { createSmartWorkflows } from "../dist/service/smart-workflow.js";
import {
  checkpointExportFile, checkpointFromContinuousRun, checkpointMarkdown, continuousJobFromCheckpoint, parseCheckpointExport, validateCheckpoint,
} from "../dist/shared/checkpoints.js";
import { createContinuousJob } from "../dist/shared/continuous.js";

const project = { name: "Project", path: "C:/example" };
const worktree = {
  id: "shared", branch: "honeycomb/edit-1", path: "C:/tree", baseCommit: "abcdef1234", state: "active",
};

function continuousJob(overrides = {}) {
  const base = createContinuousJob("Ship the feature", {
    acceptance: "Both milestones pass review",
    milestones: [{ title: "First milestone" }, { title: "Second milestone" }],
  });
  base.milestones[0].state = "completed";
  base.milestones[0].attempts = 2;
  base.milestones[0].evidence = "Implemented\nReviewed the implementation with project access.";
  base.milestones[0].tasks = ["step-1", "step-2"];
  base.milestones[0].completedAt = "2026-12-10T10:00:00.000Z";
  base.milestones[1].state = "active";
  base.milestones[1].attempts = 1;
  base.status = "paused";
  base.waitingReason = "Model ran out of usage";
  base.stopReason = "Usage limit reached";
  base.blockers = [{ at: "2026-12-10T10:05:00.000Z", reason: "Usage limit reached on opencode/default" }];
  base.attempts = 3;
  base.updatedAt = "2026-12-10T10:05:00.000Z";
  base.handoff = {
    revision: 4, baseCommit: "abcdef1234", files: ["M app.ts"], testEvidence: "npm test passed",
    remaining: ["m2 Second milestone (active)"], decisions: ["m1: reviewed"],
  };
  return { ...base, ...overrides };
}

function workflowRun(overrides = {}) {
  const job = continuousJob();
  const run = {
    id: "smart-run-1", workflowId: "smart-run-1", workflowName: "Smart workflow",
    definition: { id: "smart-run-1", name: "Smart workflow", description: "", steps: [] },
    folder: project, goal: job.goal, status: "waiting", startedAt: "2026-12-10T09:00:00.000Z",
    currentIndex: 1, steps: [{ stepId: "step-1", status: "completed" }], revision: 2, worktree,
    diff: { baseCommit: "abcdef1234", files: [{ path: "app.ts", status: "modified", patch: "+x" }] },
    smart: {
      access: "edit", context: "[]", settings: {}, freebuffDirective: "default",
      selection: { "step-1": { connector: "opencode", model: "fast", effort: "", reason: "" } },
      attempts: 3, orchestrator: { connector: "opencode", model: "fast", effort: "" }, continuous: job,
    },
  };
  return { ...run, ...overrides, smart: overrides.smart ?? run.smart };
}

test("a continuous job checkpoint keeps milestone state, evidence, budget and worktree", () => {
  const checkpoint = checkpointFromContinuousRun(workflowRun(), "2026-12-10T11:00:00.000Z");
  assert.equal(checkpoint.id, "smart-run-1");
  assert.equal(checkpoint.sourceRunId, "smart-run-1");
  assert.equal(checkpoint.status, "interrupted");
  assert.equal(checkpoint.goal, "Ship the feature");
  assert.equal(checkpoint.project.path, "C:/example");
  assert.equal(checkpoint.worktree.id, "shared");
  assert.equal(checkpoint.providerId, "opencode");
  assert.equal(checkpoint.model, "fast");
  assert.deepEqual(checkpoint.continuous.milestones.map((milestone) => milestone.state), ["completed", "active"]);
  assert.deepEqual(checkpoint.continuous.milestones[0].tasks, ["step-1", "step-2"]);
  assert.equal(checkpoint.continuous.milestones[0].attempts, 2);
  assert.equal(checkpoint.continuous.milestones[1].attempts, 1);
  assert.match(checkpoint.completed.join("\n"), /m1 First milestone completed/);
  assert.ok(checkpoint.pending.some((line) => /m2 \(active\): Second milestone/.test(line)));
  assert.equal(checkpoint.quota.observed, true);
  assert.match(checkpoint.quota.message, /Usage limit reached/);
  assert.equal(checkpoint.continuous.attempts, 3);
  assert.equal(checkpoint.continuous.budget.maxWorkerAttempts, 20);
  assert.match(checkpoint.decisions.join("\n"), /m1:/);
  assert.match(checkpoint.decisions.join("\n"), /npm test passed/);
  assert.match(checkpoint.changedFiles[0], /modified app\.ts/);
  assert.equal(checkpoint.continuous.handoff.testEvidence, "npm test passed");
  assert.equal(checkpoint.task.includes("m2"), true);
});

test("continuous checkpoint export redacts secrets and keeps bounded milestone state", () => {
  const job = continuousJob({ goal: "Ship it with sk-abcdefghijklmnopqrstuvwx", acceptance: "Use ghp_abcdefghijklmnopqrstuvwx" });
  job.milestones[1].evidence = "Used OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwx";
  const checkpoint = checkpointFromContinuousRun(workflowRun({
    smart: { ...workflowRun().smart, continuous: job },
  }));
  assert.doesNotMatch(JSON.stringify(checkpoint), /sk-abcdefghijklmnopqrstuvwx|ghp_abcdefghijklmnopqrstuvwx/);
  const file = checkpointExportFile(checkpoint);
  assert.match(file, /"kind": "honeycomb-checkpoint"/);
  assert.deepEqual(parseCheckpointExport(file).continuous.milestones.map((milestone) => milestone.state), ["completed", "active"]);
  const markdown = checkpointMarkdown(checkpoint);
  assert.match(markdown, /## Continuous job milestones/);
  assert.match(markdown, /done: m1 First milestone/);
  assert.match(markdown, /active: m2 Second milestone/);
  assert.match(markdown, /## Resume/);
  assert.doesNotMatch(markdown, /sk-abcdefghijklmnopqrstuvwx|ghp_abcdefghijklmnopqrstuvwx/);

  // Untrusted continuous state is normalised, ignored when invalid, and never unbounded.
  const ignored = validateCheckpoint({ ...checkpoint, continuous: { version: 2 } });
  assert.equal(ignored.continuous, undefined);
  const long = validateCheckpoint({ ...checkpoint, continuous: { ...checkpoint.continuous, goal: "g".repeat(20_000) } });
  assert.ok(long.continuous.goal.length <= 8_000);
  const bounded = validateCheckpoint({
    ...checkpoint,
    continuous: { ...checkpoint.continuous, milestones: [{ id: "m1", title: "T", state: "active", evidence: "e".repeat(5_000), tasks: [] }] },
  });
  assert.ok(bounded.continuous.milestones[0].evidence.length <= 1_200);
});

test("continuous resume restores milestone state and refuses unsafe or cross-machine worktrees", () => {
  const checkpoint = checkpointFromContinuousRun(workflowRun());
  const resumed = continuousJobFromCheckpoint(checkpoint, { projectPath: "C:/example", worktree });
  assert.equal(resumed.job.status, "interrupted");
  assert.equal(resumed.job.clockStartedAt, undefined);
  assert.equal(resumed.job.stopReason, undefined);
  assert.match(resumed.job.waitingReason, /Restored from a checkpoint/);
  assert.equal(resumed.job.milestones[0].state, "completed");
  assert.equal(resumed.job.milestones[1].state, "active");
  assert.deepEqual(resumed.job.milestones[0].tasks, ["step-1", "step-2"]);
  assert.match(resumed.job.milestones[0].evidence, /Reviewed the implementation/);
  assert.equal(resumed.job.attempts, 3);
  assert.match(resumed.notes.join(" "), /1 completed milestone preserved/);
  assert.notEqual(resumed.job, checkpoint.continuous, "the stored checkpoint is not mutated");

  assert.throws(() => continuousJobFromCheckpoint(checkpoint, { projectPath: "C:/other", worktree }), /different project/);
  assert.throws(() => continuousJobFromCheckpoint(checkpoint, { projectPath: "C:/example" }), /read-only until that worktree exists/);
  assert.throws(() => continuousJobFromCheckpoint(checkpoint, { projectPath: "C:/example", worktree: { ...worktree, id: "other" } }),
    /no longer available here/);
  assert.throws(() => continuousJobFromCheckpoint(checkpoint, { projectPath: "C:/example", worktree, worktreeAvailable: false }),
    /read-only until that worktree exists/);
  assert.throws(() => continuousJobFromCheckpoint({ ...checkpoint, continuous: undefined }, { projectPath: "C:/example", worktree }),
    /no continuous job state/);

  const applied = checkpointFromContinuousRun(workflowRun({ worktree: { ...worktree, state: "applied" } }));
  assert.throws(() => continuousJobFromCheckpoint(applied, { projectPath: "C:/example", worktree }),
    /no longer available for continuation/);
  const completed = checkpointFromContinuousRun(workflowRun({ status: "completed" }));
  assert.throws(() => continuousJobFromCheckpoint(completed, { projectPath: "C:/example", worktree }), /already completed/);

  // Windows path comparison ignores slash direction and case.
  const windows = continuousJobFromCheckpoint(checkpoint, { projectPath: "c:\\example", worktree });
  assert.equal(windows.job.goal, "Ship the feature");
});

test("the checkpoint store saves, exports and resumes a continuous checkpoint", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-continuous-checkpoint-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createCheckpointStore(() => join(root, "checkpoints.json"));
  const run = workflowRun();
  const saved = await store.saveContinuous(run, "2026-12-10T11:00:00.000Z");
  assert.equal(saved.continuous.milestones[1].state, "active");
  await store.flush();
  assert.equal((await store.list()).length, 1);

  const markdown = await store.exportMarkdown(run.id);
  assert.match(markdown, /## Continuous job milestones/);
  const file = await store.exportFile(run.id);
  assert.match(file, /"continuous"/);
  const imported = await store.importFile(file);
  assert.equal(imported.id, run.id);
  assert.equal((await store.list()).length, 1, "re-importing the same continuous run updates its record");

  const result = await store.resumeContinuous(run.id, { projectPath: "C:/example", worktree });
  assert.equal(result.job.milestones[0].state, "completed");
  assert.equal(result.job.milestones[1].state, "active");
  await assert.rejects(store.resumeContinuous("missing"), /no longer available/);
});

test("a continuous job resumes from an exported checkpoint with milestone state and no replay", async () => {
  const connector = (id, ...models) => ({
    connector: id,
    catalog: {
      selected: models[0],
      models: models.map((model) => ({ id: model, name: model, available: true, online: false, efforts: ["low", "medium", "high"] })),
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
  const service = (replies) => {
    const requests = [];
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
      async available() { return catalog; },
      canStart: () => true,
      async save() { return true; },
      publish() {},
      notify() {},
      notifyOrchestratorSwitch() {},
      async inspectChanges() { return "modified app.ts"; },
    });
    return { smart, requests };
  };
  const waitFor = async (predicate) => {
    for (let i = 0; i < 400; i++) {
      if (predicate()) return;
      await setImmediate();
    }
    assert.fail("The continuous workflow did not transition.");
  };

  const request = {
    goal: "Resolve the reported issue", access: "edit",
    orchestrator: { connector: "opencode", model: "opencode-go/fast-flash", effort: "" },
  };
  const continuous = {
    acceptance: "Both acceptance criteria are verified",
    milestones: [{ title: "First milestone" }, { title: "Second milestone" }],
  };
  const first = service([
    task({ mode: "code", edit: true, milestone: "m1" }), "Implemented first",
    task({ mode: "code", edit: false, milestone: "m1", inputs: ["step-1"] }), "Reviewed first",
    task({ mode: "code", edit: true, milestone: "m2" }),
    { run: { status: "failed", worktree, events: [{ type: "error", text: "Usage limit reached" }] } },
  ]);
  const id = first.smart.start({ ...request, continuous }, project, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => first.smart.find(id)?.status === "waiting" && !first.smart.busy());
  const paused = structuredClone(first.smart.find(id));
  assert.deepEqual(paused.smart.continuous.milestones.map((milestone) => milestone.state), ["completed", "active"]);
  const initialRequests = first.requests.length;

  const checkpoint = checkpointFromContinuousRun(paused, "2026-12-10T11:00:00.000Z");
  const roundTripped = parseCheckpointExport(checkpointExportFile(checkpoint));
  const restored = continuousJobFromCheckpoint(roundTripped, { projectPath: project.path, worktree: paused.worktree });
  assert.deepEqual(restored.job.milestones.map((milestone) => milestone.state), ["completed", "active"]);

  const savedForRestart = structuredClone(paused);
  savedForRestart.status = "interrupted";
  savedForRestart.finishedAt = undefined;
  delete savedForRestart.smart.pending;
  savedForRestart.smart.continuous = restored.job;

  const second = service([
    task({ mode: "code", edit: true, milestone: "m2" }), "Implemented second",
    task({ mode: "code", edit: false, milestone: "m2", inputs: ["step-4"] }), "Reviewed second",
    { action: "finish", reply: "Recovered from checkpoint." },
  ]);
  second.smart.restore([savedForRestart]);
  const afterRestore = second.smart.find(id);
  assert.equal(afterRestore.status, "interrupted");
  assert.equal(afterRestore.smart.continuous.milestones[0].state, "completed");
  assert.equal(afterRestore.smart.continuous.milestones[1].state, "active");
  assert.equal(second.requests.length, 0, "restoring starts no provider run");

  second.smart.resume(id);
  await waitFor(() => second.smart.find(id)?.status === "completed" && !second.smart.busy());
  const finished = second.smart.find(id);
  assert.equal(first.requests.length, initialRequests, "the original paused run is not replayed");
  assert.equal(second.requests[0].mode, "chat", "the coordinator starts again with the restored job context");
  assert.match(second.requests[0].prompt, /Continuous job/);
  assert.match(second.requests[1].worktreeId ?? "", /shared/);
  assert.match(second.requests[0].prompt, /"state":"completed"/);
  assert.deepEqual(finished.smart.continuous.milestones.map((milestone) => milestone.state), ["completed", "completed"]);
  assert.deepEqual(finished.smart.continuous.milestones[0].tasks, ["step-1", "step-2"], "completed milestone work is not replayed");
  assert.equal(paused.smart.continuous.milestones[1].attempts, 1);
  assert.equal(finished.smart.continuous.milestones[1].attempts, 3, "the failed attempt is retained beside the two new worker attempts");
  assert.equal(finished.smart.continuous.status, "completed");
  assert.equal(finished.smart.reply, "Recovered from checkpoint.");
});
