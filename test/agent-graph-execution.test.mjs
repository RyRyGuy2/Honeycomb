import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentGraphExecutions, validateGraphTasks } from "../dist/service/agent-graph-execution.js";
import { validateGraph, validateGraphExecution } from "../dist/shared/agent-graph.js";

function agent(id, overrides = {}) {
  return { id, name: id.toUpperCase(), providerId: "codex", model: "", effort: "", instructions: `Do ${id}`,
    mode: "chat", edit: false, timeoutMs: 300_000, ...overrides };
}

function definition(overrides = {}) {
  return validateGraph({
    version: 1, id: "example", name: "Example", description: "",
    agents: [agent("a"), agent("b")],
    edges: [],
    policies: { maxConcurrentAgents: 1, maxTasks: 100, maxMessages: 100, approveDelegations: false },
    ...overrides,
  });
}

function graphStore(value) {
  const saves = [];
  const removed = [];
  return {
    saves, removed,
    async readGraph() { return { version: 1, revision: 3, data: value }; },
    async saveExecution(execution) {
      const parsed = validateGraphExecution(execution);
      saves.push(parsed);
      return { version: 1, revision: parsed.revision, data: parsed };
    },
    async removeExecution(id) {
      removed.push(id);
      return true;
    },
  };
}

function fakeRuns() {
  const records = new Map();
  const waiters = new Map();
  const starts = [];
  let next = 1;
  function finish(runId, status = "completed", text = "done") {
    const run = records.get(runId);
    assert.ok(run, `run ${runId} exists`);
    if (run.status !== "running") return run;
    run.status = status;
    run.events.push({ type: status === "failed" ? "error" : "message", text, runId, sequence: ++run.revision,
      at: new Date().toISOString() });
    for (const resolve of waiters.get(runId) ?? []) resolve(run);
    waiters.delete(runId);
    return run;
  }
  return {
    records, starts, finish,
    async schedule(folder, request, signal) {
      if (signal?.aborted) throw new Error("The queued run was cancelled.");
      const id = `run-${next++}`;
      const run = { id, providerId: request.providerId, providerName: request.providerId, mode: request.mode,
        folder, prompt: request.prompt, startedAt: new Date().toISOString(), status: "running", events: [], usage: {},
        revision: 0, ...(request.conversationId ? { conversationId: request.conversationId } : {}),
        ...(request.graphExecutionId ? { graphExecutionId: request.graphExecutionId } : {}) };
      records.set(id, run);
      starts.push({ id, request });
      return id;
    },
    waitForRun(runId) {
      const run = records.get(runId);
      assert.ok(run, `run ${runId} exists`);
      if (run.status !== "running") return Promise.resolve(run);
      return new Promise((resolve) => {
        const pending = waiters.get(runId) ?? [];
        pending.push(resolve);
        waiters.set(runId, pending);
      });
    },
    stop(runId) {
      finish(runId, "cancelled", "Run stopped.");
    },
    runById(runId) {
      return records.get(runId);
    },
  };
}

async function waitFor(condition, label = "condition") {
  for (let index = 0; index < 200; index++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

function setup(value = definition(), options = {}) {
  const store = graphStore(value);
  const runs = fakeRuns();
  const published = [];
  const graph = createAgentGraphExecutions({
    runs, graphs: store, publish: (execution) => published.push(execution),
    save: (execution) => store.saveExecution(execution),
    ...options,
  });
  return { graph, store, runs, published };
}

test("graph tasks require the dependencies that would otherwise wait forever", () => {
  const graph = definition({ edges: [{ id: "dep", from: "a", to: "b", kind: "dependency" }] });
  assert.throws(() => validateGraphTasks(graph, { b: "work" }), /A needs a task/);
  assert.deepEqual(validateGraphTasks(graph, { a: "one", b: "two" }), { a: "one", b: "two" });
  assert.throws(() => validateGraphTasks(graph, { a: "x", missing: "y" }), /unknown agent/);
});

test("a dependency runs after its source and receives an explicit result", async () => {
  const value = definition({ edges: [
    { id: "dep", from: "a", to: "b", kind: "dependency" },
    { id: "result", from: "a", to: "b", kind: "result-forwarding" },
  ] });
  const { graph, runs } = setup(value);
  const execution = await graph.start({ graphId: "example", definitionRevision: 3, tasks: { a: "first", b: "second" } });
  await waitFor(() => runs.starts.length === 1, "first agent");
  assert.equal(runs.starts[0].request.graphAgentId, "a");
  assert.equal(runs.starts[0].request.graphExecutionId, execution.id);
  runs.finish(runs.starts[0].id, "completed", "The first result");
  await waitFor(() => runs.starts.length === 2, "dependent agent");
  assert.equal(runs.starts[1].request.graphAgentId, "b");
  assert.match(runs.starts[1].request.prompt, /The first result/);
  assert.match(runs.starts[1].request.prompt, /second/);
  runs.finish(runs.starts[1].id, "completed", "The second result");
  await waitFor(() => execution.status === "completed", "completion");
  assert.equal(execution.agents.find((entry) => entry.configId === "a").conversationId, runs.starts[0].id);
  assert.equal(execution.agents.find((entry) => entry.configId === "b").conversationId, runs.starts[1].id);
  assert.ok(execution.events.some((event) => event.type === "message" && event.text.includes("first result")));
});

test("a failed prerequisite blocks dependents and fails the graph without starting them", async () => {
  const value = definition({ edges: [{ id: "dep", from: "a", to: "b", kind: "dependency" }] });
  const { graph, runs } = setup(value);
  const execution = await graph.start({ graphId: "example", definitionRevision: 3, tasks: { a: "first", b: "second" } });
  await waitFor(() => runs.starts.length === 1, "first agent");
  runs.finish(runs.starts[0].id, "failed", "Provider failed");
  await waitFor(() => execution.status === "failed", "failure");
  assert.equal(runs.starts.length, 1);
  const blocked = execution.agents.find((entry) => entry.configId === "b");
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.error, /did not complete/);
});

test("independent eligible agents are dispatched together up to the graph limit", async () => {
  const value = definition({ policies: { maxConcurrentAgents: 2, maxTasks: 100, maxMessages: 100, approveDelegations: false } });
  const { graph, runs } = setup(value);
  const execution = await graph.start({ graphId: "example", definitionRevision: 3, tasks: { a: "one", b: "two" } });
  await waitFor(() => runs.starts.length === 2, "parallel agents");
  assert.equal(execution.status, "running");
  assert.ok(execution.agents.every((entry) => entry.status === "running"));
  runs.finish(runs.starts[0].id, "completed", "A");
  runs.finish(runs.starts[1].id, "completed", "B");
  await waitFor(() => execution.status === "completed", "completion");
});

test("stopping one graph leaves another graph's owned run running", async () => {
  const value = definition({ agents: [agent("a")] });
  const { graph, runs } = setup(value);
  const first = await graph.start({ graphId: "example", definitionRevision: 3, tasks: { a: "one" } });
  const second = await graph.start({ graphId: "example", definitionRevision: 3, tasks: { a: "two" } });
  await waitFor(() => runs.starts.length === 2, "both agents");
  graph.stop({ executionId: first.id });
  await waitFor(() => first.status === "cancelled", "first stopped");
  assert.equal(runs.records.get(runs.starts[0].id).status, "cancelled");
  assert.equal(runs.records.get(runs.starts[1].id).status, "running");
  assert.equal(second.status, "running");
  runs.finish(runs.starts[1].id, "completed", "two");
  await waitFor(() => second.status === "completed", "second completion");
});

test("delegation approval and communication quotas are enforced", async () => {
  const value = definition({
    policies: { maxConcurrentAgents: 1, maxTasks: 100, maxMessages: 2, approveDelegations: true },
    edges: [{ id: "delegate", from: "a", to: "b", kind: "delegation" }],
  });
  const { graph, runs } = setup(value);
  const execution = await graph.start({ graphId: "example", definitionRevision: 3, tasks: { a: "start" } });
  await waitFor(() => runs.starts.length === 1, "first agent");
  runs.finish(runs.starts[0].id, "completed", "ready to delegate");
  await waitFor(() => execution.agents.find((entry) => entry.configId === "a").status === "completed", "first completion");
  const pending = graph.delegate({ executionId: execution.id, from: "a", to: "b", kind: "delegation", task: "review" });
  assert.equal(pending.approval.status, "pending");
  assert.equal(execution.status, "waiting");
  assert.equal(runs.starts.length, 1);
  graph.approve({ executionId: execution.id, approvalId: pending.approval.id, approve: true });
  await waitFor(() => runs.starts.length === 2, "delegated agent");
  assert.match(runs.starts[1].request.prompt, /review/);
  runs.finish(runs.starts[1].id, "completed", "reviewed");
  await waitFor(() => execution.status === "completed", "completion");
  assert.throws(() => graph.delegate({ executionId: execution.id, from: "a", to: "b", kind: "communication", task: "again" }),
    /not accepting changes/);
});

test("live changes are versioned and only affect future scheduling", async () => {
  const value = definition({ agents: [agent("a")] });
  const { graph, runs } = setup(value);
  const execution = await graph.start({ graphId: "example", definitionRevision: 3, tasks: { a: "start" } });
  await waitFor(() => runs.starts.length === 1, "first agent");
  const revision = execution.definitionRevision;
  graph.addAgent({ executionId: execution.id, agent: agent("b") });
  assert.equal(execution.definitionRevision, revision + 1);
  graph.addEdge({ executionId: execution.id, edge: { id: "delegate", from: "a", to: "b", kind: "delegation" } });
  assert.equal(execution.definitionRevision, revision + 2);
  assert.throws(() => graph.removeAgent({ executionId: execution.id, agentId: "a" }), /Stop this agent/);
  runs.finish(runs.starts[0].id, "completed", "done");
  await waitFor(() => execution.agents.find((entry) => entry.configId === "a").status === "completed", "first completion");
  graph.delegate({ executionId: execution.id, from: "a", to: "b", kind: "delegation", task: "next" });
  await waitFor(() => runs.starts.length === 2, "live agent");
  runs.finish(runs.starts[1].id, "completed", "done too");
  await waitFor(() => execution.status === "completed", "completion");
});

test("restored running graphs are interrupted and never started again", async () => {
  const value = definition({ agents: [agent("a")] });
  const { graph, runs } = setup(value);
  const execution = await graph.start({ graphId: "example", definitionRevision: 3, tasks: { a: "one" } });
  await waitFor(() => runs.starts.length === 1, "first agent");
  const restored = createAgentGraphExecutions({ runs, graphs: graphStore(value) });
  restored.restore([execution]);
  const record = restored.find(execution.id);
  assert.equal(record.status, "interrupted");
  assert.equal(record.agents[0].status, "cancelled");
  assert.equal(runs.starts.length, 1);
});


test("a graph's Code agents share one worktree so one review applies their changes", async () => {
  const value = definition({
    agents: [
      agent("a", { providerId: "opencode", mode: "code", edit: true }),
      agent("b", { providerId: "opencode", mode: "code", edit: true }),
    ],
    policies: { maxConcurrentAgents: 2, maxTasks: 100, maxMessages: 100, approveDelegations: false },
  });
  const worktree = { id: "worktree-shared", branch: "honeycomb/edit-shared", path: "/tmp/honeycomb-shared",
    baseCommit: "0123456789abcdef0123", state: "active" };
  const created = [];
  const worktrees = {
    async create(repository) {
      created.push(repository);
      return worktree;
    },
  };
  const { graph, runs } = setup(value, { worktrees });
  const execution = await graph.start({ graphId: "example", definitionRevision: 3, tasks: { a: "one", b: "two" },
    folder: { name: "Example", path: "/tmp/example" } });
  assert.deepEqual(created, ["/tmp/example"], "one worktree is created for the execution");
  assert.equal(execution.worktree.id, "worktree-shared");
  assert.ok(execution.events.some((event) => event.text.includes("share")), "the shared worktree is recorded");
  await waitFor(() => runs.starts.length === 2, "both editing agents");
  assert.equal(runs.starts[0].request.worktreeId, "worktree-shared");
  assert.equal(runs.starts[0].request.edit, true);
  assert.equal(runs.starts[1].request.worktreeId, "worktree-shared");
  runs.finish(runs.starts[0].id, "completed", "first edit");
  runs.finish(runs.starts[1].id, "completed", "second edit");
  await waitFor(() => execution.status === "completed", "completion");
});

test("a chat-only graph creates no worktree", async () => {
  const value = definition({ agents: [agent("a"), agent("b")] });
  const created = [];
  const { graph } = setup(value, { worktrees: { async create(repository) { created.push(repository); return undefined; } } });
  const execution = await graph.start({ graphId: "example", definitionRevision: 3, tasks: { a: "one" },
    folder: { name: "Example", path: "/tmp/example" } });
  assert.deepEqual(created, []);
  assert.equal(execution.worktree, undefined);
  graph.stop({ executionId: execution.id });
});

test("a saved execution keeps a complete worktree and rejects a malformed one", () => {
  const base = {
    version: 1, id: "execution-1", graphId: "example", definition: definition(), definitionRevision: 3,
    status: "running", startedAt: new Date().toISOString(), revision: 1,
    agents: [], messages: [], approvals: [], events: [], usage: {},
  };
  assert.equal(validateGraphExecution(base).worktree, undefined);
  const worktree = { id: "worktree-1", branch: "honeycomb/edit-1", path: "/tmp/edit-1", baseCommit: "abc1234", state: "active" };
  assert.deepEqual(validateGraphExecution({ ...base, worktree }), { ...base, worktree });
  assert.throws(() => validateGraphExecution({ ...base, worktree: { ...worktree, state: "gone" } }), /worktree state/);
  assert.throws(() => validateGraphExecution({ ...base, worktree: { ...worktree, branch: "" } }), /Worktree branch/);
});

test("only a finished graph run can be deleted, and its record leaves the history", async () => {
  const value = definition({ agents: [agent("a")] });
  const { graph, store, runs } = setup(value);
  const execution = await graph.start({ graphId: "example", definitionRevision: 3, tasks: { a: "one" } });
  await waitFor(() => runs.starts.length === 1, "first agent");
  await assert.rejects(graph.removeExecution({ executionId: execution.id }), /Stop this graph/);
  assert.equal(graph.find(execution.id), execution, "a running execution is kept");
  runs.finish(runs.starts[0].id, "completed", "done");
  await waitFor(() => execution.status === "completed", "completion");
  assert.equal(await graph.removeExecution({ executionId: execution.id }), true);
  assert.equal(graph.find(execution.id), undefined);
  assert.deepEqual(store.removed, [execution.id]);
  await assert.rejects(graph.removeExecution({ executionId: "graph-run-missing" }), /no longer recorded/);
});