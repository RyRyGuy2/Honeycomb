import assert from "node:assert/strict";
import { test } from "node:test";
import { createGraphLayoutPersistence } from "../dist/renderer/graph-layout-persistence.js";
import { placeGraphNodes } from "../dist/renderer/workflow-graph.js";

const scope = { kind: "workflow", id: "example" };
const layout = (x) => ({ positions: [{ agentId: "a", x, y: 0 }], viewport: { x: 0, y: 0, zoom: 1 } });
const stored = (revision, value) => ({ version: 1, revision, data: { version: 1, graphId: "view-id", ...value } });

test("new live agents do not cover existing manually positioned agents", () => {
  const existing = new Map([["worker", { x: 0, y: 0 }], ["removed", { x: 800, y: 0 }]]);
  const positions = placeGraphNodes(["coordinator", "worker"], existing);
  assert.deepEqual(positions.get("worker"), { x: 0, y: 0 });
  const coordinator = positions.get("coordinator");
  assert.ok(Math.abs(coordinator.x) >= 220 || Math.abs(coordinator.y) >= 110);
  assert.equal(positions.has("removed"), false);
});

test("a saved layout restores and subsequent changes use its revision", async () => {
  const writes = [];
  const restored = [];
  const persistence = createGraphLayoutPersistence({ scope, restore: (value) => { restored.push(value); return true; }, status() {},
    api: { readWorkflowGraphLayout: async () => stored(4, layout(1)), saveWorkflowGraphLayout: async (request) => {
      writes.push(request);
      return stored(5, request.layout);
    } } });
  await persistence.load();
  assert.deepEqual(restored, [layout(1)]);
  persistence.change(layout(2));
  await persistence.flush();
  assert.equal(writes[0].expectedRevision, 4);
  assert.deepEqual(writes[0].layout, layout(2));
});

test("a local edit made while loading is not replaced by the saved view", async () => {
  let finishRead;
  const writes = [];
  const restored = [];
  const persistence = createGraphLayoutPersistence({ scope, restore: (value) => { restored.push(value); return true; }, status() {},
    api: { readWorkflowGraphLayout: () => new Promise((resolve) => { finishRead = resolve; }),
      saveWorkflowGraphLayout: async (request) => { writes.push(request); return stored(3, request.layout); } } });
  const loading = persistence.load();
  persistence.change(layout(8));
  finishRead(stored(2, layout(1)));
  await loading;
  await persistence.flush();
  assert.deepEqual(restored, []);
  assert.equal(writes[0].expectedRevision, 2);
  assert.deepEqual(writes[0].layout, layout(8));
});

test("changes during an in-flight save are serialized without losing the latest position", async () => {
  let finishFirst;
  const writes = [];
  const persistence = createGraphLayoutPersistence({ scope, restore: () => true, status() {},
    api: { readWorkflowGraphLayout: async () => undefined, saveWorkflowGraphLayout: (request) => {
      writes.push(request);
      return writes.length === 1 ? new Promise((resolve) => { finishFirst = resolve; }) : Promise.resolve(stored(2, request.layout));
    } } });
  await persistence.load();
  persistence.change(layout(1));
  const saving = persistence.flush();
  persistence.change(layout(2));
  persistence.change(layout(3));
  finishFirst(stored(1, layout(1)));
  await saving;
  assert.deepEqual(writes.map((entry) => [entry.expectedRevision, entry.layout.positions[0].x]), [[0, 1], [1, 3]]);
});

test("failed or stale writes stop rather than overwriting a different view", async () => {
  const messages = [];
  let writes = 0;
  const persistence = createGraphLayoutPersistence({ scope, restore: () => true, status: (message) => messages.push(message),
    api: { readWorkflowGraphLayout: async () => undefined, saveWorkflowGraphLayout: async () => { writes++; throw Error("stale"); } } });
  await persistence.load();
  persistence.change(layout(1));
  await persistence.flush();
  persistence.change(layout(2));
  await persistence.flush();
  assert.equal(writes, 1);
  assert.equal(persistence.isFailed(), true);
  assert.match(messages.at(-1), /Could not save/);
});
