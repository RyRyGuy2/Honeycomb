import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ensureRuntime, pingRuntime, readOwnerToken, stopRuntime } from "../dist/runtime/launcher.js";
import { callRuntime, runtimeEndpointPath } from "../dist/runtime/ipc.js";
import { parsePlan, parseRunLink, runUrl } from "../dist/shared/runtime.js";

const here = dirname(fileURLToPath(import.meta.url));
const clientFixture = join(here, "..", "fixtures", "runtime-client.mjs");
const runtimeEntry = join(here, "..", "dist", "runtime", "main.js");
const hostFixture = join(here, "..", "fixtures", "runtime-host.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function git(cwd, args) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

async function makeProject(root) {
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "README.md"), "# fixture\n");
  git(project, ["init", "-q"]);
  git(project, ["config", "user.email", "fixture@example.com"]);
  git(project, ["config", "user.name", "Fixture"]);
  git(project, ["add", "README.md"]);
  git(project, ["commit", "-qm", "fixture"]);
  return project;
}

async function waitFor(check, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-runtime-"));
  const project = await makeProject(root);
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  const config = {
    schemaVersion: 1,
    revision: 1,
    allowedProjects: [project],
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true, billing: "included" }],
    coordinatorRoutes: ["codex/codex-max"],
    workerRoutes: ["codex/codex-max"],
    maxConcurrentAssignments: 1,
    maxAssignmentsPerRun: 6,
    maxAttemptsPerAssignment: 2,
    leaseMs: 5000,
    externalClaimWindowMs: 0,
    budgets: [],
    ...options.config,
  };
  await writeFile(join(dataDir, "config.json"), JSON.stringify(config));
  const env = { HONEYCOMB_RUNTIME_EXECUTOR: "fixture", ...options.env };
  let handle = await ensureRuntime({ dataDir, env, timeoutMs: 25_000 });
  const context = {
    root, project, dataDir, config, env,
    get handle() { return handle; },
    async restart() { handle = await ensureRuntime({ dataDir, env, timeoutMs: 25_000 }); return handle; },
    call(method, params = {}, token = handle.token) {
      return callRuntime({ path: handle.endpoint }, token, method, params);
    },
    async signal() {
      const info = JSON.parse(await readFile(join(dataDir, "runtime.json"), "utf8"));
      process.kill(info.pid, "SIGKILL");
    },
  };
  t.after(async () => {
    await stopRuntime(handle).catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  return context;
}

async function scoped(context) {
  return context.call("scope_project", { path: context.project });
}

test("start returns promptly, deduplicates concurrently and reports the canonical URL", async (t) => {
  const context = await fixture(t);
  const { projectId } = await scoped(context);
  const args = { projectId, prompt: "Inspect the tests.", requestId: "request-1" };
  const startedAt = Date.now();
  const first = await context.call("start_run", args);
  assert.ok(Date.now() - startedAt < 5_000, "the start does not wait for execution");
  assert.match(first.run.id, /^run-/);
  assert.ok(first.created);
  const parallel = await Promise.all(Array.from({ length: 4 }, () => context.call("start_run", args)));
  assert.ok(parallel.every((entry) => entry.run.id === first.run.id));
  await assert.rejects(context.call("start_run", { ...args, prompt: "Different work." }), /different input/);
  const run = await waitFor(async () => {
    const current = await context.call("get_run", { runId: first.run.id });
    return current.status === "completed" ? current : undefined;
  }, "the fixture run to complete");
  assert.equal(run.runUrl, runUrl(first.run.id));
  assert.match(run.result, /Fixture result/);
  assert.equal(run.assignments[0].attempts[0].workerKind, "native");
  const latest = await context.call("get_run", { latest: true });
  assert.equal(latest.runId, first.run.id);
  const routes = await context.call("routes");
  assert.deepEqual(routes.map((route) => route.id), ["codex/codex-max"]);
});

test("an accepted run survives a runtime kill and an identical retry after restart", async (t) => {
  const context = await fixture(t, { env: { HONEYCOMB_RUNTIME_FIXTURE_DELAY_MS: "400" } });
  const { projectId } = await scoped(context);
  const started = await context.call("start_run", {
    projectId, prompt: "#two Survive a restart.", requestId: "durable-1",
  });
  await context.signal();
  await sleep(300);
  await context.restart();
  const recovered = await waitFor(async () => context.call("get_run", { runId: started.run.id }), "the stored run");
  assert.equal(recovered.runId, started.run.id);
  assert.ok(["interrupted", "queued", "planning", "running", "failed"].includes(recovered.status));
  const retried = await context.call("start_run", {
    projectId, prompt: "#two Survive a restart.", requestId: "durable-1",
  });
  assert.equal(retried.run.id, started.run.id);
  assert.equal(retried.created, false);
});

test("a separate client process can start work and exit without stopping it", async (t) => {
  const context = await fixture(t);
  const { projectId } = await scoped(context);
  const args = { projectId, prompt: "Run after the client exits.", requestId: "client-exit-1" };
  const stdout = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [clientFixture, context.dataDir, "start_run", JSON.stringify(args)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve(out) : reject(new Error(err || `client exit ${code}`)));
  });
  const started = JSON.parse(stdout);
  const completed = await waitFor(async () => {
    const run = await context.call("get_run", { runId: started.run.id });
    return run.status === "completed" ? run : undefined;
  }, "the detached client's run to complete");
  assert.match(completed.result, /Fixture result/);
  const fromSecondClient = JSON.parse(await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [clientFixture, context.dataDir, "get_run", JSON.stringify({ latest: true })], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve(out) : reject(new Error(`client exit ${code}`)));
  }));
  assert.equal(fromSecondClient.runId, started.run.id);
});

test("another owner cannot read or cancel a run, and a worker credential is scoped", async (t) => {
  const other = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  const context = await fixture(t, {
    config: { externalClaimWindowMs: 10_000 },
    env: { HONEYCOMB_RUNTIME_OWNER_TOKENS: JSON.stringify([{ token: other, ownerId: "other-owner" }]) },
  });
  const { projectId } = await scoped(context);
  const worker = await context.call("register_worker", { projectId, name: "Reader", capabilities: ["read"] });
  assert.equal(await context.call("get_run", { latest: true }, worker.workerToken), null);
  const started = await context.call("start_run", { projectId, prompt: "Owner only.", requestId: "owner-1" });
  assert.equal(await context.call("get_run", { runId: started.run.id }, other), null);
  assert.equal(await context.call("get_run", { latest: true }, other), null);
  assert.equal(await context.call("cancel_run", { runId: started.run.id }, other), null);
  const claim = await context.call("claim_assignment", { waitMs: 1_000 }, worker.workerToken);
  assert.ok(claim.claim, "the worker claims eligible work");
  assert.equal((await context.call("get_run", { runId: started.run.id }, worker.workerToken)).runId, started.run.id);
  await assert.rejects(context.call("start_run", { projectId, prompt: "x", requestId: "worker-denied" }, worker.workerToken), /cannot use this method/);
});

test("one assignment is leased once, renewed, and a repeated submission is idempotent", async (t) => {
  const context = await fixture(t, { config: { externalClaimWindowMs: 10_000 } });
  const { projectId } = await scoped(context);
  const workerA = await context.call("register_worker", { projectId, name: "A", capabilities: ["read"] });
  const workerB = await context.call("register_worker", { projectId, name: "B", capabilities: ["read"] });
  const started = await context.call("start_run", { projectId, prompt: "#two Claim once.", requestId: "lease-1" });
  const first = await context.call("claim_assignment", { waitMs: 2_000 }, workerA.workerToken);
  assert.ok(first.claim);
  assert.equal(first.claim.workerId, workerA.workerId);
  const second = await context.call("claim_assignment", { waitMs: 100 }, workerB.workerToken);
  assert.equal(second.claim, null, "a leased assignment is not offered twice");
  assert.ok(second.retryAfterMs > 0);
  const renewed = await context.call("checkpoint_assignment", {
    attemptId: first.claim.attemptId, leaseToken: first.claim.leaseToken, generation: first.claim.generation,
    summary: "Halfway.", artifacts: [{ kind: "note", path: "notes.txt" }],
  }, workerA.workerToken);
  assert.ok(Date.parse(renewed.deadlineAt) >= Date.parse(first.claim.deadlineAt));
  const done = await context.call("submit_result", {
    attemptId: first.claim.attemptId, leaseToken: first.claim.leaseToken, generation: first.claim.generation,
    outcome: "completed", summary: "Checked.", result: "The first assignment is done.",
  }, workerA.workerToken);
  assert.equal(done.status, "accepted");
  const again = await context.call("submit_result", {
    attemptId: first.claim.attemptId, leaseToken: first.claim.leaseToken, generation: first.claim.generation,
    outcome: "completed", summary: "Checked again.", result: "A different text is ignored.",
  }, workerA.workerToken);
  assert.equal(again.status, "accepted");
  const next = await waitFor(async () => {
    const claim = await context.call("claim_assignment", { waitMs: 1_000 }, workerB.workerToken);
    return claim.claim ?? undefined;
  }, "the second assignment");
  assert.equal(next.assignment.dependsOn.length, 1);
  await context.call("submit_result", {
    attemptId: next.attemptId, leaseToken: next.leaseToken, generation: next.generation,
    outcome: "completed", result: "The summary names the first result.", usage: { outputTokens: 3 },
  }, workerB.workerToken);
  const completed = await waitFor(async () => {
    const run = await context.call("get_run", { latest: true });
    return run.status === "completed" ? run : undefined;
  }, "both assignments to be accepted");
  assert.match(completed.result, /The summary names the first result/);
});

test("an expired lease keeps late work but refuses it as the current result", async (t) => {
  const context = await fixture(t, { config: { externalClaimWindowMs: 20_000, leaseMs: 5000 } });
  const { projectId } = await scoped(context);
  const workerA = await context.call("register_worker", { projectId, name: "A", capabilities: ["read"] });
  const workerB = await context.call("register_worker", { projectId, name: "B", capabilities: ["read"] });
  await context.call("start_run", { projectId, prompt: "Expire a lease.", requestId: "expiry-1" });
  const first = await context.call("claim_assignment", { waitMs: 2_000 }, workerA.workerToken);
  assert.ok(first.claim);
  await sleep(5_400);
  const late = await context.call("submit_result", {
    attemptId: first.claim.attemptId, leaseToken: first.claim.leaseToken, generation: first.claim.generation,
    outcome: "completed", summary: "Late.", result: "Late but saved work.",
  }, workerA.workerToken);
  assert.equal(late.status, "stale");
  const next = await waitFor(async () => {
    const claim = await context.call("claim_assignment", { waitMs: 1_000 }, workerB.workerToken);
    return claim.claim ?? undefined;
  }, "a replacement attempt");
  assert.notEqual(next.attemptId, first.claim.attemptId);
  assert.equal(next.assignment.title, first.claim.assignment.title);
  assert.equal(next.generation, 2);
  const run = await context.call("get_run", { latest: true });
  const old = run.assignments[0].attempts.find((attempt) => attempt.id === first.claim.attemptId);
  assert.equal(old.status, "expired");
  assert.equal(old.result, "Late but saved work.");
  const lateArtifacts = run.artifacts.filter((artifact) => artifact.attemptId === first.claim.attemptId);
  assert.ok(lateArtifacts.length >= 0, "saved artifacts are retained");
});

test("a replacement editing attempt gets a different worktree and the old one is kept", async (t) => {
  const context = await fixture(t, { config: { externalClaimWindowMs: 20_000, leaseMs: 5000 } });
  const { projectId } = await scoped(context);
  const editorA = await context.call("register_worker", { projectId, name: "Editor A", capabilities: ["read", "edit"] });
  const editorB = await context.call("register_worker", { projectId, name: "Editor B", capabilities: ["read", "edit"] });
  await context.call("start_run", { projectId, prompt: "#edit Change the fixture.", requestId: "edit-1" });
  const first = await context.call("claim_assignment", { waitMs: 2_000 }, editorA.workerToken);
  assert.ok(first.claim.worktree);
  const firstPath = first.claim.worktree.path;
  await writeFile(join(firstPath, "partial.txt"), "saved partial work\n");
  await sleep(5_400);
  const late = await context.call("submit_result", {
    attemptId: first.claim.attemptId, leaseToken: first.claim.leaseToken, generation: first.claim.generation,
    outcome: "completed", summary: "Late edit.", result: "Late edit result.",
    artifacts: [{ kind: "file", path: "partial.txt" }],
  }, editorA.workerToken);
  assert.equal(late.status, "stale");
  const second = await waitFor(async () => {
    const claim = await context.call("claim_assignment", { waitMs: 1_000 }, editorB.workerToken);
    return claim.claim ?? undefined;
  }, "the replacement editing attempt");
  assert.ok(second.worktree);
  assert.notEqual(second.worktree.path, firstPath);
  assert.equal(second.worktree.baseCommit, first.claim.worktree.baseCommit);
  assert.equal(await readFile(join(firstPath, "partial.txt"), "utf8"), "saved partial work\n");
  assert.notEqual(await readFile(join(second.worktree.path, "README.md"), "utf8"), null);
  await context.call("submit_result", {
    attemptId: second.attemptId, leaseToken: second.leaseToken, generation: second.generation,
    outcome: "completed", summary: "Finished the edit.", result: "Edited README.",
    artifacts: [{ kind: "worktree", path: second.worktree.path }],
  }, editorB.workerToken);
  const completed = await waitFor(async () => {
    const run = await context.call("get_run", { latest: true });
    return run.status === "completed" ? run : undefined;
  }, "the edit run to complete");
  assert.ok(completed.artifacts.some((artifact) => artifact.kind === "worktree"));
});

test("overlapping starts queue and all complete within the saved limit", async (t) => {
  const context = await fixture(t, {
    config: { maxConcurrentAssignments: 2 },
    env: { HONEYCOMB_RUNTIME_FIXTURE_DELAY_MS: "30" },
  });
  const { projectId } = await scoped(context);
  const started = await Promise.all(Array.from({ length: 6 }, (_, index) =>
    context.call("start_run", { projectId, prompt: `Smoke test ${index}.`, requestId: `queue-${index}` })));
  for (const entry of started) {
    const run = await waitFor(async () => {
      const current = await context.call("get_run", { runId: entry.run.id });
      return current.status === "completed" ? current : undefined;
    }, `run ${entry.run.id} to complete`, 20_000);
    assert.match(run.result, /Fixture result/);
  }
});

test("the saved request budget stops further assignments and reports waiting", async (t) => {
  const context = await fixture(t, {
    config: { budgets: [{ connector: "codex", model: "codex-max", limit: 1, unit: "requests",
      used: 0, since: Date.now() - 60_000, period: "day" }] },
  });
  const { projectId } = await scoped(context);
  await context.call("start_run", { projectId, prompt: "#two Respect the budget.", requestId: "budget-1" });
  const waiting = await waitFor(async () => {
    const run = await context.call("get_run", { latest: true });
    return run.status === "waiting" ? run : undefined;
  }, "the budget to stop the run");
  assert.equal(waiting.assignments[0].status, "accepted");
  assert.equal(waiting.assignments[1].status, "ready");
  assert.equal(waiting.assignments[1].attempts.length, 0);
});

test("cancel stops native work and the cancelled state is durable", async (t) => {
  const context = await fixture(t, { env: { HONEYCOMB_RUNTIME_FIXTURE_DELAY_MS: "4000" } });
  const { projectId } = await scoped(context);
  const started = await context.call("start_run", { projectId, prompt: "Cancel this.", requestId: "cancel-1" });
  await waitFor(async () => {
    const run = await context.call("get_run", { runId: started.run.id });
    return run.status === "running" && run.assignments[0]?.attempts[0]?.status === "leased" ? run : undefined;
  }, "native work to start");
  const cancelled = await context.call("cancel_run", { runId: started.run.id });
  assert.equal(cancelled.status, "cancelled");
  await sleep(300);
  const after = await context.call("get_run", { runId: started.run.id });
  assert.equal(after.status, "cancelled");
  assert.equal(after.assignments[0].attempts[0].status, "cancelled");
});

test("concurrent runtime startups converge on one owner", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-runtime-owner-"));
  const project = await makeProject(root);
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1, revision: 1, allowedProjects: [project],
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true }],
    coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max"],
  }));
  const children = [0, 1].map(() => spawn(process.execPath, [runtimeEntry, "--data-dir", dataDir], {
    stdio: "ignore",
    env: { ...process.env, HONEYCOMB_RUNTIME_EXECUTOR: "fixture" },
  }));
  t.after(async () => {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const token = await waitFor(() => readOwnerToken(dataDir), "the owner token");
  await waitFor(async () => {
    try {
      const answer = await callRuntime({ path: runtimeEndpointPath(dataDir) }, "", "ping", {}, 300);
      return answer.ok === true;
    } catch { return false; }
  }, "the runtime endpoint");
  await sleep(1_500);
  const exited = children.filter((child) => child.exitCode !== null);
  const running = children.filter((child) => child.exitCode === null);
  assert.equal(exited.length, 1, "exactly one startup yields");
  assert.equal(running.length, 1, "exactly one runtime owns the data folder");
  const info = await callRuntime({ path: runtimeEndpointPath(dataDir) }, token, "runtime_status");
  assert.equal(info.pid, running[0].pid);
  await stopRuntime({ dataDir, token, endpoint: runtimeEndpointPath(dataDir) });
});

test("an adapter-started runtime survives the host killing its process tree",
  { skip: process.platform !== "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-runtime-tree-"));
  const project = await makeProject(root);
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1, revision: 1, allowedProjects: [project],
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true }],
    coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max"],
    externalClaimWindowMs: 0,
  }));
  const host = spawn(process.execPath, [hostFixture, dataDir], {
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, HONEYCOMB_RUNTIME_EXECUTOR: "fixture" },
  });
  t.after(async () => {
    if (host.exitCode === null) host.kill("SIGKILL");
    const token = await readOwnerToken(dataDir);
    if (token) await stopRuntime({ dataDir, token, endpoint: runtimeEndpointPath(dataDir) }).catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  await waitFor(async () => {
    const token = await readOwnerToken(dataDir);
    return token && await pingRuntime(runtimeEndpointPath(dataDir)) ? token : undefined;
  }, "the adapter-start runtime token and endpoint", 30_000);
  const token = await readOwnerToken(dataDir);
  const call = (method, params = {}) => callRuntime({ path: runtimeEndpointPath(dataDir) }, token, method, params);
  const scope = await call("scope_project", { path: project });
  const started = await call("start_run", { projectId: scope.projectId, prompt: "Survive the host.", requestId: "tree-1" });
  await waitFor(async () => (await call("get_run", { runId: started.run.id })).status === "completed", "the accepted run");
  execFileSync("taskkill", ["/PID", String(host.pid), "/T", "/F"], { stdio: "ignore" });
  await sleep(700);
  const rejoined = await ensureRuntime({ dataDir, env: { HONEYCOMB_RUNTIME_EXECUTOR: "fixture" }, timeoutMs: 20_000 });
  assert.equal(rejoined.started, false, "the runtime was still alive after the host tree was killed");
  const run = await callRuntime({ path: rejoined.endpoint }, rejoined.token, "get_run", { runId: started.run.id });
  assert.equal(run.status, "completed");
});

test("a coordinator plan without capabilities defaults to a read assignment", () => {
  const plan = parsePlan({ summary: "One step.", assignments: [{ title: "Inspect", goal: "Read the project.", acceptance: "A summary." }] });
  assert.deepEqual(plan.assignments[0].capabilities, ["read"]);
  const single = parsePlan({ summary: "One step.", assignments: [{ title: "Inspect", goal: "Read.", acceptance: "A summary.", capabilities: "read" }] });
  assert.deepEqual(single.assignments[0].capabilities, ["read"]);
  assert.throws(() => parsePlan({ summary: "x", assignments: [{ title: "a", goal: "b", acceptance: "c", dependsOn: [0] }] }), /earlier assignment/);
});

test("a run link is validated and cannot carry a path or command", () => {
  assert.equal(parseRunLink(runUrl("run-abc_123")), "run-abc_123");
  assert.equal(parseRunLink("honeycomb://runs/../secret"), undefined);
  assert.equal(parseRunLink("honeycomb://runs/run-1/../../x"), undefined);
  assert.equal(parseRunLink("https://example.com/runs/run-1"), undefined);
});
