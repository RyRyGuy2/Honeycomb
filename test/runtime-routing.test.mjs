import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRuntimeService } from "../dist/runtime/service.js";
import { RuntimeStore } from "../dist/runtime/store.js";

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

async function serviceFixture(t, options) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-routing-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const store = new RuntimeStore(join(root, "runtime.db"));
  const config = { ...baseConfig, allowedProjects: [project], ...options };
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

test("a requested route plans, runs and answers with the original request", async (t) => {
  const planned = [];
  const ran = [];
  const { service, projectId } = await serviceFixture(t, {
    // Codex comes first in saved policy. The caller asks for Nous, so Nous must do the work.
    connectors: [
      { connector: "codex", models: ["codex-max"], edit: true },
      { connector: "nous", models: ["nous-1"], edit: true },
    ],
    coordinatorRoutes: ["codex/codex-max", "nous/nous-1"],
    workerRoutes: ["codex/codex-max", "nous/nous-1"],
    executor: {
      async plan(input) {
        planned.push({ route: input.route, prompt: input.prompt });
        return {
          summary: "One step.",
          // The plan names no route, so the requested route must fill it in.
          assignments: [{ title: "Answer", goal: "Reply SMOKE_OK.", acceptance: "The reply is exactly SMOKE_OK.",
            dependsOn: [], capabilities: ["read"] }],
        };
      },
      async run(input) {
        ran.push({ connector: input.connector, model: input.model, prompt: input.prompt });
        return { status: "completed", text: "SMOKE_OK" };
      },
    },
  });
  const started = await service.startRun({
    ownerId: "owner", projectId,
    goal: "Reply SMOKE_OK.",
    prompt: "Reply SMOKE_OK. Do not read files.",
    requestId: "route-1",
    coordinator: "nous/nous-1",
  });
  const run = await waitFor(async () => {
    const current = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return current?.status === "completed" ? current : undefined;
  }, "the run to complete");

  assert.deepEqual(planned.map((entry) => entry.route), [{ connector: "nous", model: "nous-1" }]);
  assert.match(planned[0].prompt, /Do not read files/);
  assert.equal(run.assignments[0].connector, "nous");
  assert.equal(run.assignments[0].model, "nous-1");
  assert.equal(ran[0].connector, "nous");
  assert.equal(ran[0].model, "nous-1");
  assert.match(ran[0].prompt, /Do not read files/);
  assert.equal(run.result, "Answer: SMOKE_OK");
});

test("a route that cannot coordinate is refused before a run is stored", async (t) => {
  const { service, projectId } = await serviceFixture(t, {
    connectors: [
      { connector: "cline", models: ["cli-default"], edit: true, coordinate: false },
      { connector: "codex", models: ["codex-max"], edit: true },
    ],
    coordinatorRoutes: ["cline/cli-default", "codex/codex-max"],
    workerRoutes: ["cline/cli-default", "codex/codex-max"],
    executor: { plan: async () => assert.fail("the coordinator must not launch"), run: async () => assert.fail("no work") },
  });
  await assert.rejects(service.startRun({
    ownerId: "owner", projectId, goal: "Reply SMOKE_OK.", prompt: "Reply SMOKE_OK.",
    requestId: "cline-coordinator", coordinator: "cline/cli-default",
  }), /runs only with edit access|coordinator-capable/);
  assert.equal(await service.get({ ownerId: "owner" }, { latest: true }), undefined);
});

test("a plan cannot change the coordinator route the caller required", async (t) => {
  const ran = [];
  const { service, projectId } = await serviceFixture(t, {
    connectors: [
      { connector: "codex", models: ["codex-max"], edit: true },
      { connector: "nous", models: ["nous-1"], edit: true },
    ],
    coordinatorRoutes: ["codex/codex-max", "nous/nous-1"],
    workerRoutes: ["codex/codex-max", "nous/nous-1"],
    executor: {
      async plan() {
        return { summary: "Use Codex.", assignments: [{ title: "Work", goal: "Reply SMOKE_OK.",
          acceptance: "The reply is SMOKE_OK.", dependsOn: [], capabilities: ["read"],
          connector: "codex", model: "codex-max" }] };
      },
      async run(input) { ran.push(input); return { status: "completed", text: "wrong route" }; },
    },
  });
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: "Reply SMOKE_OK.", prompt: "Reply SMOKE_OK.",
    requestId: "binding-1", coordinator: "nous/nous-1",
  });
  const run = await waitFor(async () => {
    const current = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return current?.status === "failed" ? current : undefined;
  }, "the plan to be refused");
  assert.match(run.reason, /changed the route/);
  assert.match(run.error, /nous\/nous-1/);
  assert.match(run.error, /codex\/codex-max/);
  assert.equal(ran.length, 0, "Honeycomb did not launch the substituted route");
  assert.equal(run.assignments.length, 0);
});

test("a failed explicit route retries on the same route and never substitutes another", async (t) => {
  const ran = [];
  const { service, projectId } = await serviceFixture(t, {
    maxAttemptsPerAssignment: 2,
    connectors: [
      { connector: "codex", models: ["codex-max"], edit: true },
      { connector: "nous", models: ["nous-1"], edit: true },
    ],
    coordinatorRoutes: ["codex/codex-max", "nous/nous-1"],
    workerRoutes: ["codex/codex-max", "nous/nous-1"],
    executor: {
      async plan() {
        return { summary: "One step.", assignments: [{ title: "Answer", goal: "Reply SMOKE_OK.",
          acceptance: "The reply is SMOKE_OK.", dependsOn: [], capabilities: ["read"] }] };
      },
      async run(input) {
        ran.push(`${input.connector}/${input.model}`);
        return { status: "failed", text: "The connector returned no answer." };
      },
    },
  });
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: "Reply SMOKE_OK.", prompt: "Reply SMOKE_OK.",
    requestId: "retry-1", coordinator: "nous/nous-1",
  });
  const run = await waitFor(async () => {
    const current = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return current?.status === "waiting" ? current : undefined;
  }, "both attempts to be spent");
  assert.deepEqual(ran, ["nous/nous-1", "nous/nous-1"]);
  assert.equal(run.assignments[0].attempts.length, 2);
  assert.deepEqual(run.assignments[0].attempts.map((attempt) => `${attempt.connector}/${attempt.model}`),
    ["nous/nous-1", "nous/nous-1"]);
  assert.match(run.reason, /2 allowed attempts on nous\/nous-1/);
});

test("worker selection is separate from coordinator selection and both are recorded", async (t) => {
  const planned = [];
  const ran = [];
  const { service, projectId } = await serviceFixture(t, {
    connectors: [
      { connector: "codex", models: ["codex-max"], edit: true },
      { connector: "nous", models: ["nous-1"], edit: true },
    ],
    coordinatorRoutes: ["codex/codex-max"],
    workerRoutes: ["nous/nous-1"],
    executor: {
      async plan(input) {
        planned.push(input.route);
        return { summary: "One step.", assignments: [{ title: "Answer", goal: "Reply SMOKE_OK.",
          acceptance: "The reply is SMOKE_OK.", dependsOn: [], capabilities: ["read"] }] };
      },
      async run(input) {
        ran.push({ connector: input.connector, model: input.model, prompt: input.prompt });
        return { status: "completed", text: "SMOKE_OK" };
      },
    },
  });
  const prompt = "Reply SMOKE_OK. Do not read files.";
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: prompt, prompt,
    requestId: "worker-1", coordinator: "codex/codex-max", worker: "nous/nous-1",
  });
  const run = await waitFor(async () => {
    const current = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return current?.status === "completed" ? current : undefined;
  }, "the run to complete");

  assert.deepEqual(planned, [{ connector: "codex", model: "codex-max" }]);
  assert.deepEqual(ran.map(({ connector, model }) => `${connector}/${model}`), ["nous/nous-1"]);
  // The original request reaches a worker even when the goal is identical to it.
  assert.match(ran[0].prompt, /Original request:/);
  assert.match(ran[0].prompt, /Do not read files/);
  assert.equal(run.coordinator, "codex");
  assert.equal(run.coordinatorModel, "codex-max");
  assert.equal(run.workerRoute, "nous/nous-1");
  assert.equal(run.assignments[0].attempts[0].connector, "nous");
  assert.equal(run.assignments[0].attempts[0].model, "nous-1");
  assert.equal(run.result, "Answer: SMOKE_OK");
});

test("saved routes report discovery, capability and policy state", async (t) => {
  const { service, store, projectId } = await serviceFixture(t, {
    connectors: [
      { connector: "codex", models: ["codex-max", "codex-extra"], edit: true },
      // An older saved config has no coordinate flag. The adapter's own edit-only property decides.
      { connector: "hermes", models: ["cli-default"], edit: true },
      { connector: "kilo", models: ["kilo-auto/free"], edit: true },
    ],
    coordinatorRoutes: ["codex/codex-max", "hermes/cli-default"],
    workerRoutes: ["codex/codex-max", "kilo/kilo-auto/free"],
    executor: {
      async plan() { return { summary: "x", assignments: [] }; },
      async run() { return { status: "completed", text: "x" }; },
      async availability(connector) {
        if (connector === "kilo") {
          return { status: "missing-executable", detail: "Kilo Code was not found on PATH or in Honeycomb's managed install folder.",
            action: "Install Kilo Code and choose Refresh in Connectors, or set HONEYCOMB_KILO_PATH to the absolute path of its executable." };
        }
        if (connector === "hermes") return { status: "ready", canCoordinate: false };
        return { status: "ready" };
      },
    },
  });
  const routes = await service.routes("owner");
  const byId = new Map(routes.map((route) => [route.id, route]));

  assert.equal(byId.get("codex/codex-max").status, "ready");
  assert.deepEqual(byId.get("codex/codex-max").roles, ["coordinator", "worker"]);
  assert.equal(byId.get("codex/codex-max").canCoordinate, true);

  const excluded = byId.get("codex/codex-extra");
  assert.equal(excluded.status, "excluded-by-policy");
  assert.match(excluded.action, /route order/);

  const capability = byId.get("hermes/cli-default");
  assert.equal(capability.status, "unsupported-capability");
  assert.deepEqual(capability.supportedRoles, []);
  assert.match(capability.detail, /only with edit access/);
  await assert.rejects(service.startRun({
    ownerId: "owner", projectId, goal: "Reply SMOKE_OK.", prompt: "Reply SMOKE_OK.",
    requestId: "old-config-coordinator", coordinator: "hermes/cli-default",
  }), /only with edit access/);

  const missing = byId.get("kilo/kilo-auto/free");
  assert.equal(missing.status, "missing-executable");
  assert.match(missing.action, /HONEYCOMB_KILO_PATH/);

  store.recordRouteProblem({ connector: "codex", detail: "Codex is not signed in. Run codex login in a terminal.",
    action: "Run codex login in a terminal." });
  const after = new Map((await service.routes("owner")).map((route) => [route.id, route]));
  assert.equal(after.get("codex/codex-max").status, "auth-required");
  assert.match(after.get("codex/codex-max").detail, /not signed in/);

  // Selection only returns a route that can actually run. Codex now needs sign-in, and Hermes
  // cannot coordinate, so no saved coordinator route is ready.
  const selected = await service.selectRoute("owner", { needs: ["coordinator"] });
  assert.equal(selected, undefined, "a blocked or incapable coordinator is never selected");
});

test("selection and the route view respect the adapter's role capability", async (t) => {
  const { service, projectId } = await serviceFixture(t, {
    connectors: [
      { connector: "cline", models: ["cli-default"], edit: true },
      { connector: "clixad", models: ["cli-default"], edit: false },
      { connector: "codex", models: ["codex-max"], edit: true },
    ],
    // A stale config still lists the editing-only adapter as a coordinator.
    coordinatorRoutes: ["cline/cli-default", "codex/codex-max"],
    workerRoutes: ["clixad/cli-default", "cline/cli-default", "codex/codex-max"],
    executor: {
      async plan() { return { summary: "x", assignments: [] }; },
      async run() { return { status: "completed", text: "x" }; },
      async availability(connector) {
        return connector === "cline" ? { status: "ready", canCoordinate: false } : { status: "ready" };
      },
    },
  });
  const routes = new Map((await service.routes("owner")).map((route) => [route.id, route]));
  const cline = routes.get("cline/cli-default");
  assert.equal(cline.canCoordinate, false, "the adapter capability overrides a stale config flag");
  assert.equal(cline.canEdit, true);
  assert.deepEqual(cline.supportedRoles, ["worker"]);
  assert.equal(cline.status, "ready");

  assert.equal((await service.selectRoute("owner", { needs: ["coordinator"] }))?.id, "codex/codex-max");
  assert.equal((await service.selectRoute("owner", { needs: ["chat"] }))?.id, "clixad/cli-default",
    "a read-only route is preferred over an editing-only adapter for chat");
  assert.equal((await service.selectRoute("owner", { needs: ["edit"] }))?.id, "cline/cli-default",
    "an editing-only adapter can edit; a route without edit support is skipped");
  await assert.rejects(service.startRun({
    ownerId: "owner", projectId, goal: "Reply SMOKE_OK.", prompt: "Reply SMOKE_OK.",
    requestId: "stale-config-coordinator", coordinator: "cline/cli-default",
  }), /only with edit access/);
});

test("a ready assignment is picked up when another accepted run frees a slot", async (t) => {
  const { service, projectId } = await serviceFixture(t, {
    maxConcurrentAssignments: 2,
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true }],
    coordinatorRoutes: ["codex/codex-max"],
    workerRoutes: ["codex/codex-max"],
    executor: {
      async plan({ goal }) {
        if (goal.includes("#two")) {
          return { summary: "Two steps.", assignments: [
            { title: "First", goal: "First step", acceptance: "Done", dependsOn: [], capabilities: ["read"] },
            { title: "Second", goal: "Second step", acceptance: "Done", dependsOn: [0], capabilities: ["read"] },
          ] };
        }
        return { summary: "One step.", assignments: [
          { title: "Other", goal: "Other step", acceptance: "Done", dependsOn: [], capabilities: ["read"] },
        ] };
      },
      async run({ assignment }) {
        await sleep(assignment.title === "First" ? 20 : assignment.title === "Other" ? 200 : 10);
        return { status: "completed", text: `Done ${assignment.title}.` };
      },
    },
  });
  const first = await service.startRun({
    ownerId: "owner", projectId, goal: "#two Hold a slot", prompt: "#two Hold a slot", requestId: "slot-1",
  });
  await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: first.run.id });
    return run?.assignments[0]?.attempts[0]?.status === "leased" ? run : undefined;
  }, "the first assignment to start");
  const second = await service.startRun({
    ownerId: "owner", projectId, goal: "Hold the other slot", prompt: "Hold the other slot", requestId: "slot-2",
  });
  const secondDone = await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: second.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the other run to complete", 4_000);
  assert.equal(secondDone.status, "completed");
  const firstDone = await waitFor(async () => {
    const run = await service.get({ ownerId: "owner" }, { runId: first.run.id });
    return run?.status === "completed" ? run : undefined;
  }, "the deferred assignment to start after a slot frees", 4_000);
  assert.equal(firstDone.assignments[1].status, "accepted");
});

test("a restart marks ambiguous work interrupted, keeps evidence and never replays it", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-recovery-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const store = new RuntimeStore(join(root, "runtime.db"));
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const config = {
    ...baseConfig, revision: 2, allowedProjects: [project],
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true }],
    coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max"],
  };
  const make = (requestId, cancelRequested = false) => {
    const created = store.createRun({
      id: `run-${requestId}`, ownerId: "owner", projectId: "project-x", projectPath: project,
      goal: "Do it", prompt: "Do it", requestId, inputHash: requestId, configRevision: config.revision,
    });
    store.storePlan(created.run.id, 1, { summary: "One step.", assignments: [
      { title: "Work", goal: "Do it", acceptance: "Done", dependsOn: [], capabilities: ["read"] },
    ] }, () => ({ connector: "codex", model: "codex-max" }));
    store.updateRun(created.run.id, { status: "running", cancelRequested });
    const assignment = store.assignments(created.run.id)[0];
    const claim = store.claimNative(assignment.id, "native-owner", 5_000);
    return { run: store.run(created.run.id), attempt: store.attempt(claim.attempt.id) };
  };
  const interrupted = make("recover-1");
  const cancelling = make("recover-2", true);
  store.updateRun(cancelling.run.id, { status: "cancelling" });

  const reconciled = store.reconcile();
  assert.deepEqual(reconciled.interrupted, [interrupted.run.id]);

  const kept = store.run(interrupted.run.id);
  assert.equal(kept.status, "interrupted");
  assert.match(kept.reason, /did not replay/);
  assert.equal(store.attempt(interrupted.attempt.id).status, "expired");
  const event = store.events(interrupted.run.id).find((entry) => entry.type === "interrupted");
  assert.ok(event, "the interrupt is recorded");
  assert.equal(event.data.attempts[0].connector, "codex");

  const cancelled = store.run(cancelling.run.id);
  assert.equal(cancelled.status, "cancelled", "a cancellation request is not reported as an interruption");
  assert.match(cancelled.reason, /cancellation was requested/);

  const service = createRuntimeService({
    store, config: () => config,
    executor: { plan: async () => assert.fail("a restart must not plan"), run: async () => assert.fail("a restart must not run") },
    worktrees: { create: async () => ({ id: "w", path: root, branch: "b", baseCommit: "c" }) },
  });
  const view = await service.get({ ownerId: "owner" }, { runId: interrupted.run.id });
  assert.equal(view.recovery.state, "interrupted");
  assert.equal(view.recovery.replayed, false);
  assert.equal(view.assignments[0].attempts[0].connector, "codex");
});

test("an explicit coordinator removed from the saved order is refused at planning", async (t) => {
  const { service, store, projectId, project } = await serviceFixture(t, {
    connectors: [
      { connector: "codex", models: ["codex-max"], edit: true },
      { connector: "nous", models: ["nous-1"], edit: true },
    ],
    // The route was admitted when the run was accepted. A later config no longer lists it.
    coordinatorRoutes: ["nous/nous-1"],
    workerRoutes: ["nous/nous-1"],
    executor: {
      async plan() { assert.fail("a withdrawn coordinator must not plan"); },
      async run() { assert.fail("a withdrawn route must not run"); },
    },
  });
  const created = store.createRun({
    id: "run-withdrawn-coordinator", ownerId: "owner", projectId, projectPath: project,
    goal: "Reply SMOKE_OK.", prompt: "Reply SMOKE_OK.", requestId: "withdrawn-1",
    inputHash: "withdrawn-1", configRevision: 1, routeId: "codex/codex-max",
  });
  await service.advance(created.run.id);
  const run = await service.get({ ownerId: "owner" }, { runId: created.run.id });
  assert.equal(run.status, "failed");
  assert.match(run.reason, /no longer permitted/);
  assert.match(run.error, /codex\/codex-max/);
  assert.match(run.error, /coordinator order/);
});

test("an explicit worker removed from the saved order is refused, not substituted", async (t) => {
  const { service, store, projectId, project } = await serviceFixture(t, {
    connectors: [
      { connector: "codex", models: ["codex-max"], edit: true },
      { connector: "nous", models: ["nous-1"], edit: true },
    ],
    coordinatorRoutes: [],
    workerRoutes: ["codex/codex-max"],
    executor: {
      async plan() { assert.fail("a withdrawn worker must not be planned"); },
      async run() { assert.fail("a withdrawn worker must not run"); },
    },
  });
  const created = store.createRun({
    id: "run-withdrawn-worker", ownerId: "owner", projectId, projectPath: project,
    goal: "Reply SMOKE_OK.", prompt: "Reply SMOKE_OK.", requestId: "withdrawn-2",
    inputHash: "withdrawn-2", configRevision: 1, workerRoute: "nous/nous-1",
  });
  await service.advance(created.run.id);
  const run = await service.get({ ownerId: "owner" }, { runId: created.run.id });
  assert.equal(run.status, "failed");
  assert.match(run.reason, /no longer permitted/);
  assert.match(run.error, /nous\/nous-1/);
  assert.match(run.error, /worker order/);
  assert.equal(run.assignments.length, 0, "Honeycomb did not start a substitute route");
});

test("recorded sign-in evidence warns at acceptance and clears after a completed run", async (t) => {
  const { service, store, projectId } = await serviceFixture(t, {
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true }],
    coordinatorRoutes: ["codex/codex-max"],
    workerRoutes: ["codex/codex-max"],
    executor: {
      async plan() {
        return { summary: "One step.", assignments: [{ title: "Answer", goal: "Reply SMOKE_OK.",
          acceptance: "The reply is SMOKE_OK.", dependsOn: [], capabilities: ["read"] }] };
      },
      async run() { return { status: "completed", text: "SMOKE_OK" }; },
    },
  });
  store.recordRouteProblem({ connector: "codex", detail: "Codex is not signed in.",
    action: "Run codex login in a terminal." });
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: "Reply SMOKE_OK.", prompt: "Reply SMOKE_OK.",
    requestId: "auth-warning-1", coordinator: "codex/codex-max",
  });
  assert.match(started.warning, /not signed in/);
  const done = await waitFor(async () => {
    const current = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return current?.status === "completed" ? current : undefined;
  }, "the run to complete");
  const scheduled = done.events.find((event) => event.type === "dispatch-scheduled");
  assert.match(scheduled.data.warning, /not signed in/);
  const route = (await service.routes("owner")).find((entry) => entry.id === "codex/codex-max");
  assert.equal(route.status, "ready", "a successful result clears the sign-in evidence");
});

test("a worker route removed after planning is not dispatched", async (t) => {
  const ran = [];
  const { service, projectId, config } = await serviceFixture(t, {
    connectors: [
      { connector: "codex", models: ["codex-max"], edit: true },
      { connector: "nous", models: ["nous-1"], edit: true },
    ],
    coordinatorRoutes: ["codex/codex-max"],
    workerRoutes: ["nous/nous-1"],
    executor: {
      async plan() {
        // The plan starts while Nous is saved. A reload before dispatch removes it.
        config.workerRoutes = ["codex/codex-max"];
        return { summary: "One step.", assignments: [{ title: "Answer", goal: "Reply SMOKE_OK.",
          acceptance: "The reply is SMOKE_OK.", dependsOn: [], capabilities: ["read"] }] };
      },
      async run(input) { ran.push(input); return { status: "completed", text: "SMOKE_OK" }; },
    },
  });
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: "Reply SMOKE_OK.", prompt: "Reply SMOKE_OK.",
    requestId: "dispatch-withdrawn-1", coordinator: "codex/codex-max", worker: "nous/nous-1",
  });
  const run = await waitFor(async () => {
    const current = await service.get({ ownerId: "owner" }, { runId: started.run.id });
    return current?.status === "waiting" ? current : undefined;
  }, "the withdrawn route to stop dispatch");
  assert.equal(ran.length, 0, "the withdrawn worker was never launched");
  assert.equal(run.assignments[0].connector, "nous");
  assert.equal(run.assignments[0].status, "ready");
  assert.match(run.reason, /no longer includes nous\/nous-1/);
});

test("shutdown keeps a recorded cancellation as cancelled, not interrupted", async (t) => {
  const { service, store, projectId, project } = await serviceFixture(t, {
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true }],
    coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max"],
    executor: { plan: async () => assert.fail("shutdown must not plan"), run: async () => assert.fail("shutdown must not run") },
  });
  const created = store.createRun({
    id: "run-cancelled-at-shutdown", ownerId: "owner", projectId,
    projectPath: project, goal: "Do it", prompt: "Do it",
    requestId: "shutdown-cancel-1", inputHash: "shutdown-cancel-1", configRevision: 1,
  });
  store.storePlan(created.run.id, 1, { summary: "One step.", assignments: [{ title: "Work",
    goal: "Do it", acceptance: "Done", dependsOn: [], capabilities: ["read"] }] },
  () => ({ connector: "codex", model: "codex-max" }));
  store.updateRun(created.run.id, { status: "running", cancelRequested: true });
  const assignment = store.assignments(created.run.id)[0];
  const lease = store.claimNative(assignment.id, "native-owner", 5_000);
  await service.shutdown();
  const run = store.run(created.run.id);
  assert.equal(run.status, "cancelled");
  assert.match(run.reason, /cancellation was requested/);
  assert.equal(store.assignment(assignment.id).status, "cancelled", "open assignments are closed");
  assert.equal(store.attempt(lease.attempt.id).status, "cancelled", "open attempts are closed");
  assert.ok(store.events(run.id).some((event) => event.type === "cancelled"));
});
