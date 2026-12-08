import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinGraphs, graphExecutableIssues, graphTemplate, isGraphId, validateGraph } from "../dist/shared/agent-graph.js";

const templates = builtinGraphs();

test("built-in graph templates are valid, runnable definitions", () => {
  assert.ok(templates.length >= 2);
  const seen = new Set();
  for (const template of templates) {
    assert.deepEqual(validateGraph(template), template, `${template.id} round-trips validation`);
    assert.ok(isGraphId(template.id), `${template.id} is a graph id`);
    assert.ok(!seen.has(template.id), "template ids are unique");
    seen.add(template.id);
    assert.equal(template.legacy, undefined, "a template is never a legacy projection");
    assert.ok(template.agents.length >= 2, `${template.id} has at least two agents`);
    assert.ok(template.description.length > 0);
    for (const agent of template.agents) {
      assert.ok(agent.instructions.length > 0, `${agent.id} has instructions`);
      assert.equal(agent.model, "", "a template uses the connector default model");
      assert.equal(agent.effort, "", "a template uses the connector default thinking level");
      assert.equal(agent.providerId.startsWith("chat:"), false, "a template ships no chat connection");
    }
    assert.deepEqual(graphExecutableIssues(template, { name: "Example", path: "C:/example" }), [],
      `${template.id} has no execution blocker in a project`);
  }
});

test("the parallel template can run its two reviewers at once", () => {
  const parallel = templates.find((template) => template.id === "graph-parallel-review");
  assert.ok(parallel);
  assert.equal(parallel.policies.maxConcurrentAgents, 2);
  const dependencies = parallel.edges.filter((edge) => edge.kind === "dependency");
  assert.equal(dependencies.length, 2);
  const targets = new Set(dependencies.map((edge) => edge.to));
  assert.equal(targets.size, 1, "both reviewers gate the same worker");
  assert.equal(dependencies.some((edge) => edge.from === "review-a" && edge.to === "review-b"), false,
    "the reviewers do not depend on each other");
  const worker = parallel.agents.find((agent) => agent.id === "fixer");
  assert.equal(worker.edit, true, "the worker edits in a worktree");
  assert.equal(worker.mode, "code");
  const forwarded = parallel.edges.filter((edge) => edge.kind === "result-forwarding");
  assert.deepEqual(forwarded.map((edge) => edge.from).sort(), ["review-a", "review-b"]);
});

test("the serial template runs one agent at a time in order", () => {
  const serial = templates.find((template) => template.id === "graph-plan-build-review");
  assert.ok(serial);
  assert.equal(serial.policies.maxConcurrentAgents, 1);
  const order = ["plan", "build", "review"];
  assert.deepEqual(serial.agents.map((agent) => agent.id), order);
  for (let index = 1; index < order.length; index++) {
    const edge = serial.edges.find((entry) => entry.kind === "dependency" && entry.from === order[index - 1] && entry.to === order[index]);
    assert.ok(edge, `${order[index]} waits for ${order[index - 1]}`);
  }
  assert.equal(serial.agents.find((agent) => agent.id === "plan").edit, false);
  assert.equal(serial.agents.find((agent) => agent.id === "build").edit, true);
  assert.equal(serial.agents.find((agent) => agent.id === "review").edit, false);
});

test("a template is copied with a fresh id and unchanged configuration", () => {
  for (const template of templates) {
    const copy = graphTemplate(template, "graph-copy-1");
    assert.equal(copy.id, "graph-copy-1");
    assert.deepEqual(copy.agents, template.agents);
    assert.deepEqual(copy.edges, template.edges);
    assert.deepEqual(copy.policies, template.policies);
    assert.notEqual(copy, template, "the copy is a new definition");
  }
  assert.throws(() => graphTemplate(templates[0], "Not A Graph Id"), /lowercase letters, numbers and dashes/);
});
