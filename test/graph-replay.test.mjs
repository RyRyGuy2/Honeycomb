import assert from "node:assert/strict";
import { test } from "node:test";
import { REPLAY_MISSING, graphReplay } from "../dist/shared/graph-replay.js";

function execution() {
  const at = (minutes) => new Date(Date.UTC(2026, 11, 3, 12, minutes)).toISOString();
  return {
    version: 1, id: "graph-run-1", graphId: "example",
    definition: { version: 1, id: "example", name: "Example", description: "",
      agents: [],
      edges: [],
      policies: { maxConcurrentAgents: 1, maxTasks: 10, maxMessages: 10, approveDelegations: false } },
    definitionRevision: 1, status: "completed", startedAt: at(0), finishedAt: at(30), revision: 4,
    agents: [{
      id: "instance-1", configId: "a", status: "completed", attempts: [
        { id: "attempt-1", task: "first", status: "completed", startedAt: at(1), finishedAt: at(5), result: "done" },
        { id: "attempt-2", task: "second", status: "running", startedAt: at(20) },
      ],
    }],
    messages: [
      { id: "message-1", kind: "result", from: "a", to: "b", text: "first result", createdAt: at(6), status: "delivered" },
      { id: "message-2", kind: "message", from: "a", to: "b", text: "later", createdAt: at(25), status: "queued" },
    ],
    approvals: [
      { id: "approval-1", from: "a", to: "b", task: "review", createdAt: at(7), status: "approved", decidedAt: at(8) },
      { id: "approval-2", from: "a", to: "b", task: "again", createdAt: at(26), status: "pending" },
    ],
    events: [
      { id: "event-1", revision: 1, at: at(0), type: "execution", text: "Started Example." },
      { id: "event-2", revision: 2, at: at(5), type: "agent", text: "A completed.", agentId: "instance-1" },
      { id: "event-3", revision: 3, at: at(20), type: "agent", text: "A started.", agentId: "instance-1" },
      { id: "event-4", revision: 4, at: at(30), type: "execution", text: "Graph completed." },
    ],
    usage: {},
  };
}

test("the latest replay reports every recorded fact", () => {
  const frame = graphReplay(execution());
  assert.equal(frame.revision, 4);
  assert.equal(frame.events.length, 4);
  assert.equal(frame.messages.length, 2);
  assert.equal(frame.approvals.length, 2);
  assert.equal(frame.attempts.length, 2);
  assert.equal(frame.attempts[0].result, "done");
  assert.deepEqual(frame.missing, [...REPLAY_MISSING]);
  assert.ok(frame.missing.some((entry) => entry.includes("status")));
});

test("an earlier revision leaves out everything recorded after it", () => {
  const frame = graphReplay(execution(), 2);
  assert.equal(frame.revision, 2);
  assert.deepEqual(frame.events.map((event) => event.id), ["event-1", "event-2"]);
  // message-1 is created at minute 6, after the revision-2 cutoff at minute 5.
  assert.deepEqual(frame.messages, []);
  assert.deepEqual(frame.approvals, []);
  assert.deepEqual(frame.attempts.map((attempt) => attempt.id), ["attempt-1"]);
  assert.equal(frame.at, frame.events.at(-1).at);
  const later = graphReplay(execution(), 3);
  assert.deepEqual(later.approvals.map((approval) => approval.id), ["approval-1"]);
  assert.deepEqual(later.attempts.map((attempt) => attempt.id), ["attempt-1", "attempt-2"]);
  assert.deepEqual(later.messages.map((message) => message.id), ["message-1"]);
});

test("a replay never starts work and its revision is bounded", () => {
  const value = execution();
  assert.equal(graphReplay(value, 0).revision, 1);
  assert.equal(graphReplay(value, 99).revision, 4);
  assert.equal(graphReplay(value, 2.5).revision, 4);
  assert.equal(graphReplay(value, Number.NaN).revision, 4);
  const first = graphReplay(value, 1);
  assert.deepEqual(first.messages, []);
  assert.deepEqual(first.attempts, []);
  assert.equal(value.status, "completed", "the record is unchanged");
  assert.equal(value.agents[0].attempts.length, 2);
});
