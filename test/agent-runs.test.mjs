import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAgentRunSettings, validateAgentRunSettings } from "../dist/shared/agent-runs.js";

test("agent run settings keep one turn and self mode unless a supported limit was saved", () => {
  assert.deepEqual(parseAgentRunSettings(undefined), { maxConcurrentRuns: 1, workerDefaultMode: "self" });
  assert.deepEqual(parseAgentRunSettings(null), { maxConcurrentRuns: 1, workerDefaultMode: "self" });
  assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: 2 }), { maxConcurrentRuns: 2, workerDefaultMode: "self" });
  assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: 4 }), { maxConcurrentRuns: 4, workerDefaultMode: "self" });
  assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: 12 }), { maxConcurrentRuns: 12, workerDefaultMode: "self" });
  assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: Number.MAX_SAFE_INTEGER }),
    { maxConcurrentRuns: Number.MAX_SAFE_INTEGER, workerDefaultMode: "self" });
  assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: 2, workerDefaultMode: "delegate" }),
    { maxConcurrentRuns: 2, workerDefaultMode: "delegate" });
});

test("a malformed agent run limit keeps the single-run default", () => {
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "3", true, []]) {
    assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: value }), { maxConcurrentRuns: 1, workerDefaultMode: "self" });
  }
  assert.deepEqual(parseAgentRunSettings("2"), { maxConcurrentRuns: 1, workerDefaultMode: "self" });
  assert.deepEqual(parseAgentRunSettings([2]), { maxConcurrentRuns: 1, workerDefaultMode: "self" });
  assert.deepEqual(parseAgentRunSettings({}), { maxConcurrentRuns: 1, workerDefaultMode: "self" });
});

test("a malformed or missing worker default mode falls back to self", () => {
  for (const value of ["delegate", "x", "", null, true, 1, []]) {
    const expected = value === "delegate" ? "delegate" : "self";
    assert.deepEqual(parseAgentRunSettings({ maxConcurrentRuns: 3, workerDefaultMode: value }),
      { maxConcurrentRuns: 3, workerDefaultMode: expected });
  }
});

test("an explicit save accepts any positive safe integer and a valid worker default mode", () => {
  assert.deepEqual(validateAgentRunSettings({ maxConcurrentRuns: 8, workerDefaultMode: "self" }),
    { maxConcurrentRuns: 8, workerDefaultMode: "self" });
  assert.deepEqual(validateAgentRunSettings({ maxConcurrentRuns: 100, workerDefaultMode: "delegate" }),
    { maxConcurrentRuns: 100, workerDefaultMode: "delegate" });
  for (const value of [undefined, null, {}, [8], { maxConcurrentRuns: 0, workerDefaultMode: "self" },
    { maxConcurrentRuns: -1, workerDefaultMode: "self" }, { maxConcurrentRuns: 1.5, workerDefaultMode: "self" },
    { maxConcurrentRuns: Number.NaN, workerDefaultMode: "self" },
    { maxConcurrentRuns: Number.POSITIVE_INFINITY, workerDefaultMode: "self" },
    { maxConcurrentRuns: 2 ** 53, workerDefaultMode: "self" },
    { maxConcurrentRuns: "3", workerDefaultMode: "self" }, { maxConcurrentRuns: true, workerDefaultMode: "self" },
    { maxConcurrentRuns: [3], workerDefaultMode: "self" }]) {
    assert.throws(() => validateAgentRunSettings(value), /whole number of 1 or more/);
  }
  for (const workerDefaultMode of [undefined, null, "", "x", 1, true, []]) {
    assert.throws(() => validateAgentRunSettings({ maxConcurrentRuns: 8, ...(workerDefaultMode === undefined ? {} : { workerDefaultMode }) }),
      /MCP worker default/);
  }
});
