import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRuntimeService } from "../dist/runtime/service.js";
import { RuntimeStore } from "../dist/runtime/store.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function accessFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-runtime-access-"));
  const project = join(root, "project");
  const otherProject = join(root, "other");
  await mkdir(project, { recursive: true });
  await mkdir(otherProject, { recursive: true });
  const store = new RuntimeStore(join(root, "runtime.db"));
  const state = { plannedAccess: [], delayMs: 0 };
  const config = {
    revision: 1, maxConcurrentAssignments: 2, maxAssignmentsPerRun: 4, maxAttemptsPerAssignment: 1,
    leaseMs: 5_000, externalClaimWindowMs: 0, workerDefaultMode: "self", budgets: [],
    allowedProjects: [project, otherProject],
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true }],
    coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max"],
    ...(options.config ?? {}),
  };
  const executor = {
    async plan(input) {
      state.plannedAccess.push(input.access);
      if (state.delayMs) await sleep(state.delayMs);
      if (options.plan) return options.plan(input);
      return {
        summary: "One step.",
        assignments: [{
          title: "Work", goal: input.goal, acceptance: "Done.", dependsOn: [],
          capabilities: [input.access === "edit" ? "edit" : "read"],
        }],
      };
    },
    async run() {
      return { status: "completed", text: "Work done." };
    },
  };
  const service = createRuntimeService({
    store, config: () => config, executor,
    worktrees: {
      create: async () => ({
        id: "worktree-1", path: join(root, "worktree-1"), branch: "honeycomb/test", baseCommit: "base",
      }),
    },
  });
  t.after(async () => {
    await service.shutdown().catch(() => undefined);
    await sleep(10);
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const { projectId } = await service.scopeProject("owner", project);
  const { projectId: otherProjectId } = await service.scopeProject("owner", otherProject);
  return { root, project, otherProject, store, config, state, service, projectId, otherProjectId };
}

async function waitTerminal(service, runId) {
  const run = await service.wait({ ownerId: "owner" }, { runId, waitMs: 5_000 });
  assert.ok(["completed", "failed"].includes(run.status), `unexpected status ${run.status}`);
  return run;
}

test("start_run rejects an invalid access value before storing a run", async (t) => {
  const { service, projectId, store } = await accessFixture(t);
  await assert.rejects(service.startRun({
    ownerId: "owner", projectId, goal: "Read.", prompt: "Read.", requestId: "bad-access-1", access: "write",
  }), /read or edit/);
  assert.equal(store.listRuns("owner", 10).length, 0);
});

test("start_run enforces access against explicit and available routes", async (t) => {
  const noEdit = await accessFixture(t, {
    config: {
      connectors: [{ connector: "codex", models: ["codex-max"], edit: false }],
      coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max"],
    },
  });
  const base = { ownerId: "owner", projectId: noEdit.projectId, goal: "Change.", prompt: "Change." };
  await assert.rejects(noEdit.service.startRun({ ...base, requestId: "edit-none-1", access: "edit" }),
    /No saved worker route can edit/);
  await assert.rejects(noEdit.service.startRun({ ...base, requestId: "edit-coord-1", access: "edit", coordinator: "codex/codex-max" }),
    /cannot edit a worktree/);

  const mixed = await accessFixture(t, {
    config: {
      connectors: [
        { connector: "codex", models: ["codex-max"], edit: false },
        { connector: "nous", models: ["nous-1"], edit: true, coordinate: false },
      ],
      coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max", "nous/nous-1"],
    },
  });
  const mixedBase = { ownerId: "owner", projectId: mixed.projectId, goal: "Read.", prompt: "Read." };
  await assert.rejects(mixed.service.startRun({
    ...mixedBase, requestId: "read-edit-only-1", access: "read", worker: "nous/nous-1",
  }), /runs only with edit access/);
  await assert.rejects(mixed.service.startRun({
    ...mixedBase, requestId: "edit-worker-1", access: "edit", worker: "codex/codex-max",
  }), /cannot edit a worktree/);

  const coordinatorOnly = await accessFixture(t, {
    config: {
      connectors: [{ connector: "codex", models: ["codex-max"], edit: false }],
      coordinatorRoutes: ["codex/codex-max"], workerRoutes: [],
    },
  });
  await assert.rejects(coordinatorOnly.service.startRun({
    ownerId: "owner", projectId: coordinatorOnly.projectId, goal: "Change.", prompt: "Change.",
    requestId: "edit-mixed-1", access: "edit", worker: "codex/codex-max",
  }), /cannot edit a worktree/);
});

test("explicit access reaches the planner, is stored and plans the expected capabilities", async (t) => {
  const { service, projectId, state } = await accessFixture(t);
  const read = await service.startRun({
    ownerId: "owner", projectId, goal: "Read.", prompt: "Read.", requestId: "read-1", access: "read",
  });
  const readDone = await waitTerminal(service, read.run.id);
  assert.equal(readDone.status, "completed");
  assert.equal(readDone.access, "read");
  assert.deepEqual(readDone.assignments[0].capabilities, ["read"]);
  assert.equal(readDone.assignments[0].attempts[0].worktree, undefined);
  assert.match(readDone.result, /Work done/);

  const edit = await service.startRun({
    ownerId: "owner", projectId, goal: "Change.", prompt: "Change.", requestId: "edit-1", access: "edit",
  });
  const editDone = await waitTerminal(service, edit.run.id);
  assert.equal(editDone.status, "completed");
  assert.equal(editDone.access, "edit");
  assert.deepEqual(editDone.assignments[0].capabilities, ["edit"]);
  assert.equal(editDone.assignments[0].attempts[0].worktree.id, "worktree-1");
  assert.deepEqual(state.plannedAccess, ["read", "edit"]);
});

test("a plan that ignores the requested access is refused", async (t) => {
  const editFixture = await accessFixture(t, {
    plan: async () => ({
      summary: "Read only.",
      assignments: [{ title: "Read", goal: "Read.", acceptance: "Done.", dependsOn: [], capabilities: ["read"] }],
    }),
  });
  const editRun = await editFixture.service.startRun({
    ownerId: "owner", projectId: editFixture.projectId, goal: "Change.", prompt: "Change.",
    requestId: "edit-plan-1", access: "edit",
  });
  const editFailed = await waitTerminal(editFixture.service, editRun.run.id);
  assert.equal(editFailed.status, "failed");
  assert.match(editFailed.reason, /did not include an editing assignment/);
  assert.match(editFailed.error, /required edit access/);

  const readFixture = await accessFixture(t, {
    plan: async () => ({
      summary: "Edit.",
      assignments: [{ title: "Edit", goal: "Change.", acceptance: "Done.", dependsOn: [], capabilities: ["edit"] }],
    }),
  });
  const readRun = await readFixture.service.startRun({
    ownerId: "owner", projectId: readFixture.projectId, goal: "Read.", prompt: "Read.",
    requestId: "read-plan-1", access: "read",
  });
  const readFailed = await waitTerminal(readFixture.service, readRun.run.id);
  assert.equal(readFailed.status, "failed");
  assert.match(readFailed.reason, /included an editing assignment for a read-only run/);
});

test("the dedupe hash includes access", async (t) => {
  const { service, projectId } = await accessFixture(t);
  const args = { ownerId: "owner", projectId, goal: "Work.", prompt: "Work.", requestId: "hash-1" };
  const first = await service.startRun({ ...args, access: "read" });
  await waitTerminal(service, first.run.id);
  await assert.rejects(service.startRun({ ...args, access: "edit" }), /different input/);
  const repeat = await service.startRun({ ...args, access: "read" });
  assert.equal(repeat.created, false);
  assert.equal(repeat.run.id, first.run.id);
});

test("wait_run waits for a terminal status, returns at once when done and hides other owners", async (t) => {
  const { service, projectId, otherProjectId, state } = await accessFixture(t);
  state.delayMs = 250;
  const started = await service.startRun({
    ownerId: "owner", projectId, goal: "Slow.", prompt: "Slow.", requestId: "wait-1", access: "read",
  });
  const early = await service.wait({ ownerId: "owner" }, { runId: started.run.id, waitMs: 0 });
  assert.notEqual(early.status, "completed");
  assert.equal(await service.wait({ ownerId: "other" }, { runId: started.run.id, waitMs: 100 }), undefined);
  const done = await service.wait({ ownerId: "owner" }, { runId: started.run.id, waitMs: 5_000 });
  assert.equal(done.status, "completed");
  assert.match(done.result, /Work done/);

  const before = Date.now();
  const immediate = await service.wait({ ownerId: "owner" }, { runId: started.run.id, waitMs: 5_000 });
  assert.equal(immediate.status, "completed");
  assert.ok(Date.now() - before < 1_000, "a finished run returns without waiting");

  const other = await service.startRun({
    ownerId: "owner", projectId: otherProjectId, goal: "Other.", prompt: "Other.", requestId: "wait-2", access: "read",
  });
  const latest = await service.wait({ ownerId: "owner" }, { projectId: otherProjectId, waitMs: 5_000 });
  assert.equal(latest.runId, other.run.id);
  assert.equal(latest.status, "completed");
});

test("list filters runs by project and owner", async (t) => {
  const { service, projectId, otherProjectId } = await accessFixture(t);
  const first = await service.startRun({
    ownerId: "owner", projectId, goal: "One.", prompt: "One.", requestId: "list-1", access: "read",
  });
  const second = await service.startRun({
    ownerId: "owner", projectId: otherProjectId, goal: "Two.", prompt: "Two.", requestId: "list-2", access: "read",
  });
  await waitTerminal(service, first.run.id);
  await waitTerminal(service, second.run.id);
  const onlyFirst = await service.list("owner", 20, projectId);
  assert.deepEqual(onlyFirst.map((run) => run.runId), [first.run.id]);
  const onlySecond = await service.list("owner", 20, otherProjectId);
  assert.deepEqual(onlySecond.map((run) => run.runId), [second.run.id]);
  assert.equal((await service.list("other", 20)).length, 0);
  assert.equal((await service.list("owner", 1)).length, 1);
});
