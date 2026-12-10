import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AMBIGUOUS_LAUNCH_REASON, NO_ROUTE_REASON, STOP_TIMEOUT_REASON, newHandoffRecord, reconcile, switchRoute,
} from "../dist/service/route-handoff.js";

const START = 1_000;

function harness({ currentRouteId, stop, selection = { routeId: "codex/b" }, start } = {}) {
  const clock = { value: START };
  const log = [];
  const saved = [];
  const record = newHandoffRecord("handoff-1", clock.value, currentRouteId);
  const request = {
    record,
    async stop(routeId) {
      log.push(["stop", routeId]);
      return stop ? stop(log) : true;
    },
    async checkpoint() {
      log.push(["checkpoint"]);
      return "checkpoint-1";
    },
    select() {
      log.push(["select"]);
      return selection;
    },
    async start(choice) {
      log.push(["start", choice.routeId]);
      return start ? start(choice) : "run-2";
    },
    async save(value) {
      log.push(["save", value.phase]);
      saved.push(structuredClone(value));
    },
    now: () => clock.value,
    wait: async (ms) => { clock.value += ms; },
    pollIntervalMs: 1_000,
    waitTimeoutMs: 3_000,
  };
  return { clock, log, saved, request, names: () => log.map(([name]) => name) };
}

test("a switch stops the old writer, checkpoints, selects, then starts, in that order", async () => {
  const run = harness({ currentRouteId: "opencode/a" });
  const result = await switchRoute(run.request);
  assert.equal(result.status, "running");
  assert.equal(result.runId, "run-2");
  assert.deepEqual(run.names(), ["save", "stop", "save", "checkpoint", "save", "select", "save", "start", "save"]);
  assert.deepEqual(run.saved.map((record) => record.phase),
    ["stopping", "checkpointing", "selecting", "starting", "running"]);
  assert.equal(result.record.currentRouteId, "codex/b");
  assert.equal(result.record.checkpoint, "checkpoint-1");
  assert.deepEqual(result.record.attempts, [{ routeId: "codex/b", startedAt: START, runId: "run-2" }]);
});

test("the intended switch is saved before the launch starts", async () => {
  const run = harness({ currentRouteId: "opencode/a" });
  await switchRoute(run.request);
  const startIndex = run.names().indexOf("start");
  const startingIndex = run.log.findIndex(([name, phase]) => name === "save" && phase === "starting");
  assert.ok(startingIndex >= 0 && startingIndex < startIndex);
  const intent = run.saved.find((record) => record.phase === "starting");
  assert.equal(intent.nextRouteId, "codex/b");
  assert.deepEqual(intent.attempts, [{ routeId: "codex/b", startedAt: START }]);
});

test("a stop that is not confirmed in time parks the job and starts no second writer", async () => {
  const run = harness({ currentRouteId: "opencode/a", stop: () => false });
  const result = await switchRoute(run.request);
  assert.equal(result.status, "parked");
  assert.equal(result.reason, STOP_TIMEOUT_REASON);
  assert.equal(result.record.phase, "parked");
  assert.equal(run.log.filter(([name]) => name === "stop").length, 3, "it polls until the deadline");
  assert.equal(run.log.some(([name]) => name === "start"), false, "no second writer was started");
  assert.equal(run.saved.at(-1).reason, STOP_TIMEOUT_REASON);
});

test("a stop that is confirmed on a later poll starts exactly one writer", async () => {
  let calls = 0;
  const run = harness({ currentRouteId: "opencode/a", stop: () => { calls++; return calls > 1; } });
  const result = await switchRoute(run.request);
  assert.equal(result.status, "running");
  assert.equal(run.log.filter(([name]) => name === "stop").length, 2);
  assert.equal(run.log.filter(([name]) => name === "start").length, 1);
});

test("a launch that throws becomes interrupted, never replayed", async () => {
  const run = harness({ currentRouteId: "opencode/a", start: () => { throw new Error("spawn failed"); } });
  const result = await switchRoute(run.request);
  assert.equal(result.status, "interrupted");
  assert.equal(result.record.phase, "interrupted");
  assert.match(result.record.reason, /spawn failed/);
  assert.equal(run.saved.at(-1).phase, "interrupted");
  assert.equal(run.saved.at(-1).attempts.at(-1).runId, undefined);
  assert.equal(run.log.filter(([name]) => name === "start").length, 1);
});

test("a launch with no run ID becomes interrupted", async () => {
  const run = harness({ currentRouteId: "opencode/a", start: () => "" });
  const result = await switchRoute(run.request);
  assert.equal(result.status, "interrupted");
  assert.match(result.record.reason, /never replayed/);
});

test("a step with no eligible route parks instead of starting anything", async () => {
  const run = harness({ currentRouteId: "opencode/a", selection: null });
  const result = await switchRoute(run.request);
  assert.equal(result.status, "parked");
  assert.equal(result.reason, NO_ROUTE_REASON);
  assert.equal(run.log.some(([name]) => name === "start"), false);
});

test("reconcile after a restart reports the saved state and never launches", async () => {
  const starting = {
    id: "handoff-1", phase: "starting", nextRouteId: "codex/b", updatedAt: START,
    attempts: [{ routeId: "codex/b", startedAt: START }],
  };
  const snapshot = structuredClone(starting);
  const first = reconcile(starting);
  assert.equal(first.status, "interrupted");
  assert.match(first.reason, /never replayed/);
  assert.deepEqual(starting, snapshot, "reconcile does not change the record");
  assert.deepEqual(reconcile(starting), first, "the result is stable");

  const running = reconcile({ ...newHandoffRecord("handoff-1", START, "codex/b"),
    attempts: [{ routeId: "codex/b", startedAt: START, runId: "run-1" }] });
  assert.equal(running.status, "running");
  assert.equal(running.runId, "run-1");

  const parked = reconcile({ ...newHandoffRecord("handoff-1", START), phase: "parked", reason: "No route." });
  assert.deepEqual(parked, { status: "parked", record: parked.record, reason: "No route." });

  const orphan = reconcile({ ...newHandoffRecord("handoff-1", START, "codex/b"),
    attempts: [{ routeId: "codex/b", startedAt: START }] });
  assert.equal(orphan.status, "interrupted");
  assert.ok(orphan.reason.startsWith(AMBIGUOUS_LAUNCH_REASON));
});
