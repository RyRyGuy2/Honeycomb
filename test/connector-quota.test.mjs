import assert from "node:assert/strict";
import { test } from "node:test";
import { QUOTA_WARNING_REMAINING, quotaWarning, remainingPercent } from "../dist/service/connector-quota.js";

const resetAt = Date.now() + 3_600_000;

function codexQuota(remaining) {
  return {
    connector: "codex", status: "available", checkedAt: Date.now(),
    windows: [{ id: "codex:primary", label: "Codex · 5h", remaining, unit: "percent", resetsAt: resetAt }],
  };
}

test("a nearly spent window warns before the limit is reached", () => {
  assert.equal(QUOTA_WARNING_REMAINING, 15);
  assert.deepEqual(quotaWarning(codexQuota(12), ""), { remainingPercent: 12, label: "Codex · 5h", windowId: "codex:primary" });
  assert.equal(remainingPercent(codexQuota(12), ""), 12);
  assert.equal(quotaWarning(codexQuota(60), ""), undefined);
  assert.equal(quotaWarning(codexQuota(15), "").remainingPercent, 15);
});

test("unknown, stale and unrelated quota never reports headroom", () => {
  assert.equal(quotaWarning(undefined, ""), undefined);
  assert.equal(quotaWarning({ connector: "codex", status: "unavailable", windows: [] }, ""), undefined);
  assert.equal(quotaWarning({ ...codexQuota(3), status: "stale" }, ""), undefined);
  const expired = { connector: "codex", status: "available", windows: [
    { id: "codex:primary", label: "Codex · 5h", remaining: 2, unit: "percent", resetsAt: Date.now() - 1_000 },
  ] };
  assert.equal(quotaWarning(expired, ""), undefined);

  const opencode = { connector: "opencode", status: "available", windows: [
    { id: "opencode-go:weekly", label: "OpenCode Go · shared", remaining: 4, unit: "percent" },
  ] };
  assert.equal(quotaWarning(opencode, "gpt-5"), undefined, "a non-Go model is not covered by the Go window");
  assert.equal(quotaWarning(opencode, "opencode-go/kimi").remainingPercent, 4);
});

test("the tightest window decides the warning", () => {
  const quota = { connector: "codex", status: "available", windows: [
    { id: "codex:primary", label: "Codex · 5h", remaining: 48, unit: "percent", resetsAt: resetAt },
    { id: "codex:secondary", label: "Codex · weekly", remaining: 9, unit: "percent", resetsAt: resetAt },
  ] };
  assert.deepEqual(quotaWarning(quota, ""), { remainingPercent: 9, label: "Codex · weekly", windowId: "codex:secondary" });
});
