import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAgentRunSettings, validateAgentRunSettings } from "../dist/shared/agent-runs.js";

test("agent run settings keep one turn unless a supported limit was saved", () => {
  assert.deepEqual(parseAgentRunSettings(undefined), { maxConcurrentRuns: 1 });
  assert.deepEqual(parseAgentRunSettings(null), { maxConcurrentRuns: 1 });
  assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: 2 }), { maxConcurrentRuns: 2 });
  assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: 4 }), { maxConcurrentRuns: 4 });
  assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: 12 }), { maxConcurrentRuns: 12 });
  assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: Number.MAX_SAFE_INTEGER }), { maxConcurrentRuns: Number.MAX_SAFE_INTEGER });
});

test("a malformed agent run limit keeps the single-run default", () => {
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "3", true, []]) {
    assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: value }), { maxConcurrentRuns: 1 });
  }
  assert.deepEqual(parseAgentRunSettings("2"), { maxConcurrentRuns: 1 });
  assert.deepEqual(parseAgentRunSettings([2]), { maxConcurrentRuns: 1 });
  assert.deepEqual(parseAgentRunSettings({}), { maxConcurrentRuns: 1 });
});

test("an explicit save accepts any positive safe integer and rejects everything else", () => {
  assert.deepEqual(validateAgentRunSettings({ maxConcurrentRuns: 8 }), { maxConcurrentRuns: 8 });
  assert.deepEqual(validateAgentRunSettings({ maxConcurrentRuns: 100 }), { maxConcurrentRuns: 100 });
  for (const value of [undefined, null, {}, [8], { maxConcurrentRuns: 0 }, { maxConcurrentRuns: -1 }, { maxConcurrentRuns: 1.5 },
    { maxConcurrentRuns: Number.NaN }, { maxConcurrentRuns: Number.POSITIVE_INFINITY }, { maxConcurrentRuns: 2 ** 53 },
    { maxConcurrentRuns: "3" }, { maxConcurrentRuns: true }, { maxConcurrentRuns: [3] }]) {
    assert.throws(() => validateAgentRunSettings(value), /whole number of 1 or more/);
  }
});
