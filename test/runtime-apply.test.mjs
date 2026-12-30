import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRuntimeService } from "../dist/runtime/service.js";
import { RuntimeStore } from "../dist/runtime/store.js";
import { createWorktreeManager } from "../dist/service/worktree.js";

// Keep the tests independent of the developer's Git identity and global configuration.
const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: join(tmpdir(), "honeycomb-runtime-apply-test-gitconfig"),
  GIT_AUTHOR_NAME: "Honeycomb Test",
  GIT_AUTHOR_EMAIL: "honeycomb@example.test",
  GIT_COMMITTER_NAME: "Honeycomb Test",
  GIT_COMMITTER_EMAIL: "honeycomb@example.test",
};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function applyFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-runtime-apply-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  git(project, "init", "-q", "-b", "main");
  git(project, "config", "core.autocrlf", "false");
  await writeFile(join(project, "README.md"), "# fixture\n");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "Initial commit");
  const dbPath = join(root, "runtime.db");
  const worktreeRoot = join(root, "worktrees");
  let store = new RuntimeStore(dbPath);
  const state = { content: "# edited\n" };
  const makeManager = (targetStore) => {
    const manager = createWorktreeManager(() => worktreeRoot, () => {
      try { targetStore.setMeta("worktrees", JSON.stringify(manager.records())); } catch { /* The store may be closed. */ }
    });
    const saved = targetStore.meta("worktrees");
    if (saved) manager.restore(JSON.parse(saved));
    return manager;
  };
  let worktrees = makeManager(store);
  const config = {
    revision: 1, maxConcurrentAssignments: 2, maxAssignmentsPerRun: 4, maxAttemptsPerAssignment: 1,
    leaseMs: 5_000, externalClaimWindowMs: 0, workerDefaultMode: "self", budgets: [],
    allowedProjects: [project],
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true }],
    coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max"],
  };
  const makeExecutor = () => ({
    async plan({ access }) {
      assert.equal(access, "edit");
      return {
        summary: "One editing step.",
        assignments: [{
          title: "Edit the fixture", goal: "Update README.", acceptance: "README is updated.",
          dependsOn: [], capabilities: ["edit"],
        }],
      };
    },
    async run({ worktree }) {
      assert.ok(worktree, "an editing assignment runs in a worktree");
      await writeFile(join(worktree.path, "README.md"), state.content);
      return { status: "completed", text: "Edited the fixture." };
    },
  });
  let service = createRuntimeService({ store, config: () => config, executor: makeExecutor(), worktrees });
  t.after(async () => {
    await service.shutdown().catch(() => undefined);
    await sleep(10);
    try { store.close(); } catch { /* The store may be closed. */ }
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const { projectId } = await service.scopeProject("owner", project);
  return {
    root, project, dbPath, config, state, projectId,
    get service() { return service; },
    get store() { return store; },
    async restart() {
      await service.shutdown().catch(() => undefined);
      await sleep(10);
      store.close();
      store = new RuntimeStore(dbPath);
      worktrees = makeManager(store);
      service = createRuntimeService({ store, config: () => config, executor: makeExecutor(), worktrees });
      return service;
    },
  };
}

async function startEditRun(fx, requestId, content) {
  fx.state.content = content;
  const started = await fx.service.startRun({
    ownerId: "owner", projectId: fx.projectId,
    goal: "Update the fixture.", prompt: "Update the fixture.", requestId, access: "edit",
  });
  assert.equal(started.run.access, "edit");
  const done = await fx.service.wait({ ownerId: "owner" }, { runId: started.run.id, waitMs: 5_000 });
  assert.equal(done.status, "completed");
  assert.equal(done.access, "edit");
  assert.match(done.result, /Edited the fixture/);
  const attempt = done.assignments[0].attempts.find((entry) => entry.worktree);
  assert.ok(attempt?.worktree?.path, "the attempt records its worktree");
  assert.equal(await readFile(join(fx.project, "README.md"), "utf8"), "# fixture\n");
  return { runId: started.run.id, attempt };
}

test("an approved apply survives a runtime restart and commits the reviewed worktree", async (t) => {
  const fx = await applyFixture(t);
  const { runId, attempt } = await startEditRun(fx, "apply-1", "# edited\n");
  const done = await fx.service.get({ ownerId: "owner" }, { runId });
  assert.deepEqual(done.applies, []);
  assert.equal(done.events.some((event) => event.type === "completed"), true);

  const pending = await fx.service.requestApply({ ownerId: "owner" }, { runId, attemptId: attempt.id });
  assert.match(pending.applyId, /^apply-/);
  assert.equal(pending.status, "pending");
  assert.equal(pending.branch, git(fx.project, "rev-parse", "--abbrev-ref", "HEAD").trim());
  assert.match(pending.targetCommit, /^[0-9a-f]{40}$/);
  assert.equal(pending.patch, undefined, "request_apply returns no patch preview");

  const listed = await fx.service.listApplies({ ownerId: "owner" }, { runId });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].applyId, pending.applyId);
  assert.match(listed[0].patch, /\+# edited/);
  assert.ok(!listed[0].patchTruncated, "a short patch is not marked truncated");
  assert.equal(listed[0].projectPath, await realpath(fx.project));
  assert.equal((await fx.service.listApplies({ ownerId: "owner" }, { applyId: pending.applyId })).length, 1);

  const view = await fx.service.get({ ownerId: "owner" }, { runId });
  assert.equal(view.applies[0].applyId, pending.applyId);
  assert.equal(view.applies[0].status, "pending");
  assert.equal(view.events.some((event) => event.type === "apply-requested"), true);

  const saved = JSON.parse(fx.store.meta("worktrees"));
  assert.ok(saved.some((record) => record.id === attempt.worktree.id), "the worktree record is persisted");

  await fx.restart();
  const afterRestart = await fx.service.get({ ownerId: "owner" }, { runId });
  assert.equal(afterRestart.applies[0].status, "pending");
  const applied = await fx.service.decideApply({ ownerId: "owner" }, { applyId: pending.applyId, approve: true });
  assert.equal(applied.status, "applied");
  assert.match(applied.commit, /^[0-9a-f]{40}$/);
  assert.equal(applied.branch, pending.branch);
  assert.equal(await readFile(join(fx.project, "README.md"), "utf8"), "# edited\n");
  assert.equal(git(fx.project, "status", "--porcelain").trim(), "");

  const final = await fx.service.listApplies({ ownerId: "owner" }, { applyId: pending.applyId });
  assert.equal(final[0].status, "applied");
  assert.equal(final[0].commit, applied.commit);
  assert.ok(final[0].decidedAt);
  const finalView = await fx.service.get({ ownerId: "owner" }, { runId });
  assert.equal(finalView.applies[0].status, "applied");
  assert.equal(finalView.applies[0].commit, applied.commit);
  assert.equal(finalView.events.some((event) => event.type === "applied"), true);
  await assert.rejects(fx.service.requestApply({ ownerId: "owner" }, { runId, attemptId: attempt.id }),
    /no longer available to apply/);
});

test("a changed worktree is refused as stale and a fresh request applies the new change", async (t) => {
  const fx = await applyFixture(t);
  const { runId, attempt } = await startEditRun(fx, "stale-1", "# first\n");
  const first = await fx.service.requestApply({ ownerId: "owner" }, { runId, attemptId: attempt.id });
  await writeFile(join(attempt.worktree.path, "README.md"), "# second\n");
  const stale = await fx.service.decideApply({ ownerId: "owner" }, { applyId: first.applyId, approve: true });
  assert.equal(stale.status, "stale");
  assert.match(stale.reason, /changed/);
  assert.equal(await readFile(join(fx.project, "README.md"), "utf8"), "# fixture\n");
  const events = await fx.service.get({ ownerId: "owner" }, { runId });
  assert.equal(events.events.some((event) => event.type === "apply-stale"), true);

  const fresh = await fx.service.requestApply({ ownerId: "owner" }, { runId, attemptId: attempt.id });
  assert.notEqual(fresh.applyId, first.applyId);
  const applied = await fx.service.decideApply({ ownerId: "owner" }, { applyId: fresh.applyId, approve: true });
  assert.equal(applied.status, "applied");
  assert.equal(await readFile(join(fx.project, "README.md"), "utf8"), "# second\n");
});

test("list_applies bounds pending patch previews below the IPC answer limit", async (t) => {
  const fx = await applyFixture(t);
  const { runId } = await startEditRun(fx, "budget-1", "# budget\n");
  const patch = "x".repeat(200_000);
  for (let index = 0; index < 6; index++) {
    fx.store.createApplyRequest({
      runId, attemptId: `attempt-budget-${index}`, worktreeId: `worktree-budget-${index}`,
      ownerId: "owner", token: `token-${index}`, branch: "main", targetCommit: "a".repeat(40),
      patch, patchTruncated: false,
    });
  }
  const list = await fx.service.listApplies({ ownerId: "owner" }, { runId, limit: 20 });
  assert.equal(list.length, 6);
  const total = list.reduce((sum, entry) => sum + (entry.patch?.length ?? 0), 0);
  assert.equal(total, 600_000);
  assert.equal(list.filter((entry) => entry.patch !== undefined).length, 3);
  assert.equal(list.filter((entry) => entry.patch === undefined).length, 3);
  assert.ok(JSON.stringify(list).length < 2 * 1024 * 1024);
  const one = await fx.service.listApplies({ ownerId: "owner" }, { applyId: list[0].applyId });
  assert.equal(one.length, 1);
  assert.equal(one[0].patch.length, 200_000, "one applyId answer still carries its stored preview");
});

test("an apply can be rejected, superseded, withdrawn or failed without changing the project", async (t) => {
  const fx = await applyFixture(t);
  const { runId, attempt } = await startEditRun(fx, "decision-1", "# third\n");
  const request = () => fx.service.requestApply({ ownerId: "owner" }, { runId, attemptId: attempt.id });

  const a = await request();
  const rejected = await fx.service.decideApply({ ownerId: "owner" }, { applyId: a.applyId, approve: false });
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.reason, /rejected/);
  assert.equal(await readFile(join(fx.project, "README.md"), "utf8"), "# fixture\n");
  const again = await fx.service.decideApply({ ownerId: "owner" }, { applyId: a.applyId, approve: true });
  assert.equal(again.status, "rejected", "a decided request keeps its status");
  assert.equal(await readFile(join(fx.project, "README.md"), "utf8"), "# fixture\n");

  const b = await request();
  const c = await request();
  const list = await fx.service.listApplies({ ownerId: "owner" }, { runId });
  const byId = Object.fromEntries(list.map((item) => [item.applyId, item]));
  assert.equal(byId[c.applyId].status, "pending");
  assert.equal(byId[b.applyId].status, "withdrawn");
  assert.match(byId[b.applyId].reason, /newer apply request/);
  assert.equal(byId[a.applyId].status, "rejected");

  const pendingList = await fx.service.listApplies({ ownerId: "owner" }, { status: "pending" });
  assert.equal(pendingList.some((item) => item.applyId === c.applyId), true);
  assert.equal(pendingList.some((item) => item.applyId === b.applyId), false);

  const withdrawn = await fx.service.withdrawApply({ ownerId: "owner" }, { applyId: c.applyId });
  assert.equal(withdrawn.status, "withdrawn");
  assert.match(withdrawn.reason, /withdrew/);
  assert.equal((await fx.service.decideApply({ ownerId: "owner" }, { applyId: c.applyId, approve: true })).status, "withdrawn");
  assert.equal((await fx.service.listApplies({ ownerId: "owner" }, { status: "pending", runId })).length, 0);

  const d = await request();
  await writeFile(join(fx.project, "README.md"), "# local change\n");
  const failed = await fx.service.decideApply({ ownerId: "owner" }, { applyId: d.applyId, approve: true });
  assert.equal(failed.status, "failed");
  assert.ok(failed.reason && failed.reason.length > 0, "a failed apply records its reason");
  assert.equal(await readFile(join(fx.project, "README.md"), "utf8"), "# local change\n");

  const events = (await fx.service.get({ ownerId: "owner" }, { runId })).events;
  for (const type of ["apply-rejected", "apply-withdrawn", "apply-failed"]) {
    assert.equal(events.some((event) => event.type === type), true, `the run records ${type}`);
  }
  await assert.rejects(fx.service.listApplies({ ownerId: "owner" }, { status: "nope" }), /not valid/);
  assert.equal((await fx.service.listApplies({ ownerId: "other" }, { runId })).length, 0);
  await assert.rejects(fx.service.decideApply({ ownerId: "other" }, { applyId: a.applyId, approve: true }), /not found/);
});
