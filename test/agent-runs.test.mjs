import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_PARALLEL_AGENT_RUNS, parseAgentRunSettings } from "../dist/shared/agent-runs.js";

test("agent run settings keep one turn unless a supported limit was saved", () => {
  assert.equal(MAX_PARALLEL_AGENT_RUNS, 4);
  assert.deepEqual(parseAgentRunSettings(undefined), { maxConcurrentRuns: 1 });
  assert.deepEqual(parseAgentRunSettings(null), { maxConcurrentRuns: 1 });
  assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: 2 }), { maxConcurrentRuns: 2 });
  assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: MAX_PARALLEL_AGENT_RUNS }), { maxConcurrentRuns: 4 });
});

test("a malformed or out-of-range agent run limit keeps the single-run default", () => {
  for (const value of [0, -1, 1.5, MAX_PARALLEL_AGENT_RUNS + 1, Number.NaN, "3", true, []]) {
    assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: value }), { maxConcurrentRuns: 1 });
  }
  assert.deepEqual(parseAgentRunSettings("2"), { maxConcurrentRuns: 1 });
  assert.deepEqual(parseAgentRunSettings([2]), { maxConcurrentRuns: 1 });
  assert.deepEqual(parseAgentRunSettings({}), { maxConcurrentRuns: 1 });
});
