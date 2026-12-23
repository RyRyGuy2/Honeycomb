import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRuntimeService } from "../dist/runtime/service.js";
import { RuntimeStore } from "../dist/runtime/store.js";
import { createFixtureExecutor } from "../dist/runtime/executor.js";
import { parseRuntimeConfig } from "../dist/shared/runtime.js";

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

async function serviceFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-work-as-worker-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const store = new RuntimeStore(join(root, "runtime.db"));
  const config = {
    revision: 1,
    maxConcurrentAssignments: 2,
    maxAssignmentsPerRun: 4,
    maxAttemptsPerAssignment: 1,
    leaseMs: 5_000,
    externalClaimWindowMs: 20_000,
    workerDefaultMode: "self",
    budgets: [],
    allowedProjects: [project],
    connectors: [
      { connector: "codex", models: ["codex-max"], edit: true },
      { connector: "nous", models: ["nous-1"], edit: true },
    ],
    coordinatorRoutes: ["codex/codex-max"],
    workerRoutes: ["codex/codex-max", "nous/nous-1"],
    ...(options.config ?? {}),
  };
  const worktrees = [];
  const service = createRuntimeService({
    store,
    config: () => config,
    executor: options.executor ?? createFixtureExecutor(),
    worktrees: {
      create: async () => {
        if (options.worktreeError) throw new Error(options.worktreeError);
        const created = {
          id: `worktree-${worktrees.length + 1}`, path: join(root, `worktree-${worktrees.length + 1}`),
          branch: `honeycomb/attempt-${worktrees.length + 1}`, baseCommit: "base",
        };
        worktrees.push(created);
        return created;
      },
    },
  });
  t.after(async () => {
    await service.shutdown().catch(() => undefined);
    await sleep(10);
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const { projectId } = await service.scopeProject("owner", project);
  return { root, project, store, config, service, projectId, worktrees };
}

test("work_as_worker registers a worker, returns a self claim, reuses it and reports idle", async (t) => {
  const { service, store, projectId } = await serviceFixture(t);
  const registered = await service.workAsWorker({ ownerId: "owner" }, { projectId, name: "Reader", capabilities: ["read"] });
  assert.match(registered.workerId, /^worker-/);
  assert.equal(registered.mode, "idle");
  assert.equal(registered.claim, null);
  assert.ok(registered.retryAfterMs > 0);
  const stored = store.worker(registered.workerId);
  assert.equal(stored.name, "Reader");
  assert.equal(stored.kind, "external");
  assert.deepEqual(stored.capabilities, ["read"]);
  assert.equal(stored.defaultMode, undefined);
  assert.equal(stored.defaultRoute, undefined);

  const first = await service.startRun({
    ownerId: "owner", projectId, goal: "Read the fixture.", prompt: "Read the fixture.", requestId: "wa-self-1",
  });
  const pulled = await service.workAsWorker({ ownerId: "owner" }, { workerId: registered.workerId, projectId, waitMs: 2_000 });
  assert.equal(pulled.mode, "self");
  assert.equal(pulled.workerId, registered.workerId);
  assert.equal(pulled.claim.workerId, registered.workerId);
  assert.equal(pulled.claim.assignment.title, "Do the work");
  const submitted = await service.submitResult({ ownerId: "owner" }, {
    attemptId: pulled.claim.attemptId, leaseToken: pulled.claim.leaseToken, generation: pulled.claim.generation,
    outcome: "completed", summary: "Done.", result: "Read it.",
  });
  assert.equal(submitted.status, "accepted");
  const done = await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: first.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the self-claimed run to complete");
  assert.match(done.result, /Read it/);

  // Reuse needs no projectId; the worker keeps its project scope.
  const second = await service.startRun({
    ownerId: "owner", projectId, goal: "Read again.", prompt: "Read again.", requestId: "wa-self-2",
  });
  const again = await service.workAsWorker({ ownerId: "owner" }, { workerId: registered.workerId, waitMs: 2_000 });
  assert.equal(again.mode, "self");
  assert.equal(again.claim.assignment.title, "Do the work");
  await service.submitResult({ ownerId: "owner" }, {
    attemptId: again.claim.attemptId, leaseToken: again.claim.leaseToken, generation: again.claim.generation,
    outcome: "completed", summary: "Done.", result: "Read it again.",
  });
  await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: second.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the reused worker run to complete");

  const idle = await service.workAsWorker({ ownerId: "owner" }, { workerId: registered.workerId, waitMs: 0 });
  assert.equal(idle.mode, "idle");
  assert.equal(idle.claim, null);
  assert.ok(idle.retryAfterMs > 0);
});

test("registration needs an allowed project and reuse stays with its owner", async (t) => {
  const { service, projectId } = await serviceFixture(t);
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, {}), /project ID is required/);
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, { projectId: "project-nope" }),
    /not in Honeycomb's allowed project list/);
  const registered = await service.workAsWorker({ ownerId: "owner" }, { projectId });
  await assert.rejects(service.workAsWorker({ ownerId: "other" }, { workerId: registered.workerId }),
    /not registered for this owner/);
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, { workerId: "worker-nope" }),
    /not registered for this owner/);
});

test("a failed registration call does not leave an orphan worker", async (t) => {
  const { service, store, projectId } = await serviceFixture(t);
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, { projectId, route: "codex/codex-max" }),
    /only when work_as_worker delegates/);
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, {
    projectId, mode: "delegate", route: "missing/model",
  }), /requested route is not permitted/);
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, {
    projectId, defaultMode: "self", route: "codex/codex-max",
  }), /only when work_as_worker delegates/);
  const count = store.database.prepare("SELECT COUNT(*) AS count FROM workers").get().count;
  assert.equal(Number(count), 0);
});

test("work_as_worker can pull only from a named run", async (t) => {
  const { service, projectId } = await serviceFixture(t);
  const worker = await service.workAsWorker({ ownerId: "owner" }, { projectId, name: "Filtered" });
  const first = await service.startRun({
    ownerId: "owner", projectId, goal: "First run.", prompt: "First run.", requestId: "wa-run-1",
  });
  const second = await service.startRun({
    ownerId: "owner", projectId, goal: "Second run.", prompt: "Second run.", requestId: "wa-run-2",
  });
  await waitFor(async () => {
    const one = await service.get({ ownerId: "owner" }, { runId: first.run.id });
    const two = await service.get({ ownerId: "owner" }, { runId: second.run.id });
    return one?.assignments[0]?.status === "ready" && two?.assignments[0]?.status === "ready" ? true : undefined;
  }, "both runs to have ready assignments");
  const pulled = await service.workAsWorker({ ownerId: "owner" }, {
    workerId: worker.workerId, runId: second.run.id, waitMs: 2_000,
  });
  assert.equal(pulled.mode, "self");
  assert.equal(pulled.claim.runId, second.run.id);
  await service.submitResult({ ownerId: "owner" }, {
    attemptId: pulled.claim.attemptId, leaseToken: pulled.claim.leaseToken, generation: pulled.claim.generation,
    outcome: "completed", result: "Second result.",
  });
  await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: second.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the named run to complete");
  const firstRun = await service.get({ ownerId: "owner" }, { runId: first.run.id });
  assert.equal(firstRun.assignments[0].attempts.length, 0);
});

test("a claim resumes a waiting run and records the resume", async (t) => {
  const { service, store, project, projectId } = await serviceFixture(t);
  const worker = await service.workAsWorker({ ownerId: "owner" }, { projectId, name: "Resumer", defaultMode: "delegate" });
  const created = store.createRun({
    id: "run-waiting-delegate", ownerId: "owner", projectId, projectPath: project,
    goal: "Resume me.", prompt: "Resume me.", requestId: "wa-waiting-1", inputHash: "wa-waiting-1", configRevision: 1,
  });
  store.storePlan(created.run.id, 1, { summary: "One step.", assignments: [{
    title: "Resume", goal: "Resume me.", acceptance: "Done", dependsOn: [], capabilities: ["read"],
  }] }, () => ({ connector: "codex", model: "codex-max" }));
  store.updateRun(created.run.id, { status: "waiting", waitingReason: "worker availability", reason: "Waiting for a worker." });
  const delegated = await service.workAsWorker({ ownerId: "owner" }, { workerId: worker.workerId, waitMs: 2_000 });
  assert.equal(delegated.mode, "delegated");
  assert.equal(delegated.runId, created.run.id);
  const done = await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: created.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the waiting run to complete");
  const resumed = done.events.find((event) => event.type === "resumed");
  assert.match(resumed.data.text, /delegated work/);

  const selfWorker = await service.workAsWorker({ ownerId: "owner" }, { projectId, name: "Self resumer", defaultMode: "self" });
  const selfCreated = store.createRun({
    id: "run-waiting-self", ownerId: "owner", projectId, projectPath: project,
    goal: "Resume here.", prompt: "Resume here.", requestId: "wa-waiting-2", inputHash: "wa-waiting-2", configRevision: 1,
  });
  store.storePlan(selfCreated.run.id, 1, { summary: "One step.", assignments: [{
    title: "Resume here", goal: "Resume here.", acceptance: "Done", dependsOn: [], capabilities: ["read"],
  }] }, () => ({ connector: "codex", model: "codex-max" }));
  store.updateRun(selfCreated.run.id, { status: "waiting", waitingReason: "worker availability", reason: "Waiting for a worker." });
  const selfClaim = await service.workAsWorker({ ownerId: "owner" }, { workerId: selfWorker.workerId, waitMs: 2_000 });
  assert.equal(selfClaim.mode, "self");
  const selfResumed = store.events(selfCreated.run.id).find((event) => event.type === "resumed");
  assert.match(selfResumed.data.text, /external worker claimed/);
  assert.equal(store.run(selfCreated.run.id).status, "running");
  await service.submitResult({ ownerId: "owner" }, {
    attemptId: selfClaim.claim.attemptId, leaseToken: selfClaim.claim.leaseToken, generation: selfClaim.claim.generation,
    outcome: "completed", result: "Resumed result.",
  });
});

test("mode precedence uses the call, the worker default, the app default and then self", async (t) => {
  const { service, projectId } = await serviceFixture(t, { config: { workerDefaultMode: "delegate" } });
  const follower = await service.workAsWorker({ ownerId: "owner" }, { projectId, name: "Follower" });
  assert.equal(follower.mode, "idle");
  const ownSelf = await service.workAsWorker({ ownerId: "owner" }, { projectId, name: "Own self", defaultMode: "self" });

  // No mode on the call or worker: the app default delegates.
  const first = await service.startRun({
    ownerId: "owner", projectId, goal: "Delegate me.", prompt: "Delegate me.", requestId: "wa-mode-1",
  });
  const delegated = await service.workAsWorker({ ownerId: "owner" }, { workerId: follower.workerId, waitMs: 2_000 });
  assert.equal(delegated.mode, "delegated");
  assert.equal(delegated.runId, first.run.id);
  assert.equal(delegated.route, "codex/codex-max");
  const done = await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: first.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the app-default delegated run to complete");
  const attempt = done.assignments[0].attempts.find((entry) => entry.id === delegated.attemptId);
  assert.equal(attempt.workerKind, "native");
  assert.equal(attempt.workerId, follower.workerId);
  assert.match(done.result, /Fixture result/);
  const delegatedEvent = done.events.find((event) => event.type === "delegated");
  assert.equal(delegatedEvent.data.workerId, follower.workerId);
  assert.ok(done.events.some((event) => event.type === "assigned" && event.data.delegatedBy === follower.workerId));

  // The worker default self overrides the app default delegate.
  const second = await service.startRun({
    ownerId: "owner", projectId, goal: "Do it here.", prompt: "Do it here.", requestId: "wa-mode-2",
  });
  const selfClaim = await service.workAsWorker({ ownerId: "owner" }, { workerId: ownSelf.workerId, waitMs: 2_000 });
  assert.equal(selfClaim.mode, "self");
  assert.ok(selfClaim.claim);
  await service.submitResult({ ownerId: "owner" }, {
    attemptId: selfClaim.claim.attemptId, leaseToken: selfClaim.claim.leaseToken, generation: selfClaim.claim.generation,
    outcome: "completed", result: "Self result.",
  });
  await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: second.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the worker-default self run to complete");

  // A per-call mode overrides the worker default.
  const third = await service.startRun({
    ownerId: "owner", projectId, goal: "Call wins.", prompt: "Call wins.", requestId: "wa-mode-3",
  });
  const callSelf = await service.workAsWorker({ ownerId: "owner" }, { workerId: follower.workerId, mode: "self", waitMs: 2_000 });
  assert.equal(callSelf.mode, "self");
  assert.ok(callSelf.claim);
  await service.submitResult({ ownerId: "owner" }, {
    attemptId: callSelf.claim.attemptId, leaseToken: callSelf.claim.leaseToken, generation: callSelf.claim.generation,
    outcome: "completed", result: "Call self result.",
  });
  await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: third.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the call-self run to complete");
});

test("delegated route precedence follows the call, the worker default and policy", async (t) => {
  const { service, store, config, projectId } = await serviceFixture(t);
  const routed = await service.workAsWorker({ ownerId: "owner" }, {
    projectId, name: "Routed", defaultMode: "delegate", defaultRoute: "nous/nous-1",
  });
  assert.equal(routed.mode, "idle");
  const stored = store.worker(routed.workerId);
  assert.equal(stored.defaultMode, "delegate");
  assert.equal(stored.defaultRoute, "nous/nous-1");

  const first = await service.startRun({
    ownerId: "owner", projectId, goal: "Use the worker route.", prompt: "Use the worker route.", requestId: "wa-route-1",
  });
  const byDefault = await service.workAsWorker({ ownerId: "owner" }, { workerId: routed.workerId, waitMs: 2_000 });
  assert.equal(byDefault.mode, "delegated");
  assert.equal(byDefault.route, "nous/nous-1");
  const firstDone = await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: first.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the worker-route delegated run to complete");
  assert.equal(firstDone.assignments[0].attempts[0].connector, "nous");
  assert.equal(firstDone.assignments[0].attempts[0].model, "nous-1");
  assert.match(firstDone.result, /using nous\/nous-1/);

  const second = await service.startRun({
    ownerId: "owner", projectId, goal: "Use the call route.", prompt: "Use the call route.", requestId: "wa-route-2",
  });
  const byCall = await service.workAsWorker({ ownerId: "owner" }, {
    workerId: routed.workerId, route: "codex/codex-max", waitMs: 2_000,
  });
  assert.equal(byCall.mode, "delegated");
  assert.equal(byCall.route, "codex/codex-max");
  await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: second.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the call-route delegated run to complete");

  const selfWorker = await service.workAsWorker({ ownerId: "owner" }, { projectId, name: "Self only", defaultMode: "self" });
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, {
    workerId: selfWorker.workerId, route: "codex/codex-max",
  }), /only when work_as_worker delegates/);
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, {
    workerId: routed.workerId, defaultMode: "self",
  }), /registers a new worker/);
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, {
    projectId, name: "Bad route", defaultRoute: "nope",
  }), /connector\/model route ID/);
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, {
    projectId, name: "Forbidden route", defaultRoute: "missing/model",
  }), /worker default route is not permitted/);

  // A saved default route removed from policy is refused and leaves no lease.
  const held = await service.startRun({
    ownerId: "owner", projectId, goal: "No route.", prompt: "No route.", requestId: "wa-route-3",
  });
  const savedWorkerRoutes = config.workerRoutes;
  config.workerRoutes = ["codex/codex-max"];
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, { workerId: routed.workerId, waitMs: 0 }),
    /worker default route is not permitted/);
  const heldRun = await service.get({ ownerId: "owner" }, { runId: held.run.id });
  await waitFor(async () => {
    const current = await service.get({ ownerId: "owner" }, { runId: held.run.id });
    return current?.assignments[0] ? current : undefined;
  }, "the held run assignment");
  const readyRun = await service.get({ ownerId: "owner" }, { runId: held.run.id });
  assert.equal(readyRun.assignments[0].attempts.length, 0);
  assert.equal(readyRun.assignments[0].status, "ready");
  assert.ok(heldRun);
  config.workerRoutes = savedWorkerRoutes;
});

test("an explicit route outside saved policy is refused before a claim", async (t) => {
  const { service, config, projectId } = await serviceFixture(t);
  const worker = await service.workAsWorker({ ownerId: "owner" }, { projectId, name: "Picky", defaultMode: "delegate" });
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: "Policy check.", prompt: "Policy check.", requestId: "wa-policy-1",
  });
  await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return run?.assignments[0] ? run : undefined;
  }, "the planned assignment");
  const savedWorkerRoutes = config.workerRoutes;
  config.workerRoutes = ["codex/codex-max"];
  await assert.rejects(service.workAsWorker({ ownerId: "owner" }, {
    workerId: worker.workerId, route: "nous/nous-1", waitMs: 0,
  }), /requested route is not permitted/);
  config.workerRoutes = savedWorkerRoutes;
  const run = await service.get({ ownerId: "owner" }, { runId: started.run.id });
  assert.equal(run.assignments[0].attempts.length, 0);
  assert.equal(run.assignments[0].status, "ready");
});

test("a delegated edit creates a worktree and runs on the chosen route", async (t) => {
  const { service, projectId, worktrees } = await serviceFixture(t);
  const editor = await service.workAsWorker({ ownerId: "owner" }, {
    projectId, name: "Editor", capabilities: ["read", "edit"], defaultMode: "delegate",
  });
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: "#edit Update the fixture.", prompt: "#edit Update the fixture.", requestId: "wa-edit-1",
  });
  const delegated = await service.workAsWorker({ ownerId: "owner" }, { workerId: editor.workerId, waitMs: 2_000 });
  assert.equal(delegated.mode, "delegated");
  assert.equal(delegated.route, "codex/codex-max");
  const done = await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the delegated edit to complete");
  const attempt = done.assignments[0].attempts.find((entry) => entry.id === delegated.attemptId);
  assert.ok(attempt.worktree);
  assert.equal(attempt.workerKind, "native");
  assert.equal(attempt.workerId, editor.workerId);
  assert.equal(worktrees.length, 1);
  assert.equal(attempt.worktree.path, worktrees[0].path);
  assert.ok(done.events.some((event) => event.type === "worktree"));
  assert.match(done.result, /Fixture result/);
});

test("a delegated edit whose worktree fails records a failed attempt and does not hang", async (t) => {
  const { service, store, projectId } = await serviceFixture(t, { worktreeError: "The worktree could not be created." });
  const editor = await service.workAsWorker({ ownerId: "owner" }, {
    projectId, name: "Broken editor", capabilities: ["read", "edit"], defaultMode: "delegate",
  });
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: "#edit Break the worktree.", prompt: "#edit Break the worktree.", requestId: "wa-edit-fail-1",
  });
  const delegated = await service.workAsWorker({ ownerId: "owner" }, { workerId: editor.workerId, waitMs: 2_000 });
  assert.equal(delegated.mode, "delegated");
  const waiting = await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return run?.status === "waiting" ? run : undefined;
  }, "the failed edit to wait for a worker");
  const attempt = waiting.assignments[0].attempts.find((entry) => entry.id === delegated.attemptId);
  assert.equal(attempt.status, "failed");
  assert.ok(waiting.events.some((event) => event.type === "attempt-failed" && /worktree could not be created/.test(event.data.text)));
  assert.match(waiting.reason, /1 allowed attempts/);
  assert.equal(store.attemptsForRun(waiting.runId).length, 1);
});

test("a budget-blocked delegated route returns idle with a reason and leaves no lease", async (t) => {
  const { service, store, projectId } = await serviceFixture(t, {
    config: {
      budgets: [{ connector: "codex", model: "codex-max", limit: 1, unit: "requests", used: 1,
        since: Date.now() - 60_000, period: "day" }],
    },
  });
  const worker = await service.workAsWorker({ ownerId: "owner" }, {
    projectId, name: "Budgeted", defaultMode: "delegate",
  });
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: "Blocked by budget.", prompt: "Blocked by budget.", requestId: "wa-budget-1",
  });
  const idle = await service.workAsWorker({ ownerId: "owner" }, { workerId: worker.workerId, waitMs: 150 });
  assert.equal(idle.mode, "idle");
  assert.equal(idle.claim, null);
  assert.match(idle.reason, /budget is used up/);
  assert.ok(idle.retryAfterMs > 0);
  const run = await waitFor(async () => {
    const current = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return current?.assignments[0] ? current : undefined;
  }, "the run to have an assignment");
  assert.equal(run.assignments[0].attempts.length, 0);
  assert.equal(run.assignments[0].status, "ready");
  assert.equal(store.attemptsForRun(run.runId).length, 0);
});

test("a delegated worker gets idle with a reason when no execution slot is free", async (t) => {
  const base = createFixtureExecutor();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { service, store, projectId } = await serviceFixture(t, {
    config: { maxConcurrentAssignments: 1 },
    executor: {
      async plan(input) { return base.plan(input); },
      async run() { await gate; return { status: "completed", text: "Native result." }; },
    },
  });
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: "Hold the slot.", prompt: "Hold the slot.", requestId: "wa-slot-1",
  });
  await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return run?.assignments[0]?.attempts[0]?.status === "leased" ? run : undefined;
  }, "the native attempt to hold the slot");
  const registered = await service.workAsWorker({ ownerId: "owner" }, {
    projectId, name: "Delegator", defaultMode: "delegate",
  });
  assert.match(registered.workerId, /^worker-/);
  assert.equal(registered.mode, "idle");
  assert.equal(registered.claim, null);
  assert.match(registered.reason, /no free execution slot/);
  assert.equal(store.worker(registered.workerId).defaultMode, "delegate");
  release();
  await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the native attempt to finish");
});

test("a worker credential uses its own worker, skips registration and can delegate", async (t) => {
  const { service, projectId } = await serviceFixture(t);
  const registered = await service.registerWorker("owner", { projectId, name: "Scoped", capabilities: ["read"] });
  const access = { ownerId: "owner", workerId: registered.workerId };

  const first = await service.startRun({
    ownerId: "owner", projectId, goal: "Scoped read.", prompt: "Scoped read.", requestId: "wa-token-1",
  });
  const pulled = await service.workAsWorker(access, { waitMs: 2_000 });
  assert.equal(pulled.mode, "self");
  assert.equal(pulled.workerId, registered.workerId);
  assert.equal(pulled.claim.workerId, registered.workerId);
  const submitted = await service.submitResult(access, {
    attemptId: pulled.claim.attemptId, leaseToken: pulled.claim.leaseToken, generation: pulled.claim.generation,
    outcome: "completed", result: "Scoped result.",
  });
  assert.equal(submitted.status, "accepted");
  await waitFor(async () => {
    const run = await service.get(access, { runId: first.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the scoped self-claimed run to complete");

  const second = await service.startRun({
    ownerId: "owner", projectId, goal: "Scoped delegate.", prompt: "Scoped delegate.", requestId: "wa-token-2",
  });
  const delegated = await service.workAsWorker(access, { mode: "delegate", waitMs: 2_000 });
  assert.equal(delegated.mode, "delegated");
  assert.equal(delegated.route, "codex/codex-max");
  const done = await waitFor(async () => {
    const run = await service.get(access, { runId: second.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the scoped delegated run to complete");
  assert.match(done.result, /Fixture result/);
  const attempt = done.assignments[0].attempts.find((entry) => entry.id === delegated.attemptId);
  assert.equal(attempt.workerKind, "native");
  assert.equal(attempt.workerId, registered.workerId);

  await assert.rejects(service.workAsWorker(access, { workerId: "worker-other" }), /only its own worker/);
  await assert.rejects(service.workAsWorker(access, { defaultMode: "delegate" }), /registers a new worker/);
  await assert.rejects(service.workAsWorker(access, { defaultRoute: "codex/codex-max" }), /registers a new worker/);
  await assert.rejects(service.workAsWorker(access, { projectId: "project-other" }), /no access to this project/);
});

test("runtime config keeps old configs valid with self worker default and rejects a bad mode", () => {
  const raw = {
    schemaVersion: 1, revision: 1, allowedProjects: ["C:/work"], connectors: [],
    coordinatorRoutes: [], workerRoutes: [],
  };
  assert.equal(parseRuntimeConfig(raw).workerDefaultMode, "self");
  assert.equal(parseRuntimeConfig({ ...raw, workerDefaultMode: "delegate" }).workerDefaultMode, "delegate");
  assert.throws(() => parseRuntimeConfig({ ...raw, workerDefaultMode: "auto" }),
    /worker default mode must be self or delegate/);
});
