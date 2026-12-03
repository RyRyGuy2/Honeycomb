import assert from "node:assert/strict";
import { test } from "node:test";
import { workflowGraph } from "../dist/shared/workflow-graph.js";

function agent(id, inputs = [], providerId = "codex") {
  return { id, kind: "agent", title: id, providerId, model: "", effort: "", mode: "chat", edit: false,
    prompt: `Task ${id}`, inputs, output: "", timeoutMs: 300_000 };
}

const definition = { id: "example", name: "Example", description: "", steps: [agent("first"),
  { id: "approval", kind: "gate", title: "Review", feedbackStepId: "first", maxRevisions: 1 },
  agent("second", ["first", "approval"], "freebuff")] };

test("the graph projects agents and actual input relationships without inventing gate nodes", () => {
  const graph = workflowGraph(definition);
  assert.deepEqual(graph.nodes.map((node) => node.id), ["first", "second"]);
  assert.deepEqual(graph.edges.map(({ from, to, kind }) => ({ from, to, kind })),
    [{ from: "first", to: "second", kind: "result-forwarding" }]);
  assert.equal(graph.nodes[1].manual, true);
  assert.equal(graph.nodes[0].status, "pending");
  assert.equal(graph.edges[0].sequential, true);
  const sequence = workflowGraph({ ...definition, steps: [agent("first"), agent("second")] });
  assert.equal(sequence.edges[0].kind, "dependency");
});

test("the run view links only recorded attempts and exposes real status and activity", () => {
  const record = { id: "workflow-run", definition, steps: [{ stepId: "first", status: "running", runId: "attempt" },
    { stepId: "approval", status: "pending" }, { stepId: "second", status: "pending" }] };
  const history = [{ id: "attempt", events: [{ type: "tool_call", text: "Reading files\nsrc/main.ts" }] }];
  const graph = workflowGraph(definition, record, history);
  assert.equal(graph.nodes[0].runId, "attempt");
  assert.equal(graph.nodes[0].activity, "Reading files");
  assert.equal(graph.nodes[0].status, "running");
  assert.equal(graph.nodes[1].runId, undefined);
  assert.equal(workflowGraph(definition, record, []).nodes[0].runId, undefined);
});

test("Smart delegation appears only when a coordinator turn was recorded", () => {
  const record = { id: "smart-run", definition, smart: {}, steps: [{ stepId: "first", status: "completed" }] };
  assert.equal(workflowGraph(definition, record, []).nodes.some((node) => node.name === "Smart coordinator"), false);
  const history = [{ id: "coordinator", workflowRunId: "smart-run", workflowPlanner: true, providerName: "Codex", model: "model",
    status: "completed", startedAt: "2026-01-01T00:00:00Z", prompt: "Coordinate", events: [] }];
  const graph = workflowGraph(definition, record, history);
  assert.equal(graph.nodes[0].runId, "coordinator");
  assert.equal(graph.edges.filter((edge) => edge.kind === "delegation").length, 2);
  assert.equal(workflowGraph(definition, record, [{ ...history[0], prompt: "" }]).nodes[0].runId, undefined);
});
