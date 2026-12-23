import assert from "node:assert/strict";
import { test } from "node:test";
import { QUOTA_WARNING_REMAINING, antigravityQuotaWindows, readAntigravity, quotaWarning, remainingPercent } from "../dist/service/connector-quota.js";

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

test("Antigravity reads reported model-group percentages without applying them to unrelated routes", () => {
  const response = { status: "SUCCESS", command: { name: "usage", data: { groups: [
    { name: "Gemini Models", description: "Models within this group: Gemini", buckets: [
      { id: "gemini-weekly", name: "Weekly Limit Remaining", remaining_fraction: 0.925, reset_time: "2030-01-03T12:00:00Z" },
      { id: "gemini-five-hour", name: "5-hour limit", remaining_fraction: 0, reset_time: "1970-01-01T00:00:00Z" },
    ] },
    { name: "Other Models", buckets: [{ id: "weekly", name: "Weekly", remaining_fraction: 1 }] },
  ] } } };
  const windows = antigravityQuotaWindows(response);
  assert.equal(windows.length, 3);
  assert.equal(windows[0].remaining, 92.5);
  assert.equal(windows[0].resetsAt, Date.parse("2030-01-03T12:00:00Z"));
  assert.match(windows[0].label, /Gemini Models.*Weekly/);
  assert.match(windows[0].detail, /Models within this group: Gemini/);
  assert.equal(windows[1].remaining, 0);
  assert.equal(windows[1].resetsAt, undefined);
  assert.equal(windows[2].remaining, 100);
  assert.equal(new Set(windows.map((window) => window.id)).size, 3);
  assert.equal(remainingPercent({ connector: "antigravity", status: "available", windows }, "gemini-model"), undefined);
  assert.equal(quotaWarning({ connector: "antigravity", status: "available", windows }, "other-model"), undefined);
});

test("Antigravity rejects malformed responses and skips unverified percentages", () => {
  assert.throws(() => antigravityQuotaWindows({ status: "ERROR", command: { name: "usage", data: { groups: [] } } }));
  assert.throws(() => antigravityQuotaWindows({ status: "SUCCESS", command: { name: "usage", data: {} } }));
  assert.throws(() => antigravityQuotaWindows({ status: "SUCCESS", command: { name: "usage", data: {
    groups: [{ name: "Gemini", buckets: [{ id: "invalid", remaining_fraction: 2 }] }],
  } } }));
  assert.deepEqual(antigravityQuotaWindows({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }), []);
  const windows = antigravityQuotaWindows({ status: "SUCCESS", command: { name: "usage", data: { groups: [
    { name: "Gemini", buckets: [
      { id: "bad-number", remaining_fraction: 1.2 }, { id: "bad-type", remaining_fraction: "0.5" },
      { id: "negative", remaining_fraction: -0.1 }, { id: "valid", remaining_fraction: 0.5, reset_time: "2030-01-01T12:00:00" },
      { id: "valid", remaining_fraction: 0.4 },
    ] },
  ] } } });
  assert.equal(windows.length, 1);
  assert.equal(windows[0].remaining, 50);
  assert.equal(windows[0].resetsAt, undefined);
});

test("Antigravity checks sign-in without opening a background login and reads usage only when signed in", async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const resolve = async () => ({ file: "agy", args: [] });
  const signedOut = await readAntigravity(signal, { resolve, run: async (options) => {
    calls.push(options.args);
    return { code: 1, output: "", stderr: "not signed in" };
  } });
  assert.deepEqual(signedOut, []);
  assert.deepEqual(calls, [["login", "--status"]]);
  const signedIn = await readAntigravity(signal, { resolve, run: async (options) => {
    calls.push(options.args);
    return options.args[0] === "login" ? { code: 0, output: "", stderr: "" } : {
      code: 0, stderr: "", output: JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [
        { name: "Gemini", buckets: [{ id: "weekly", remaining_fraction: 0.4 }] },
      ] } } }),
    };
  } });
  assert.deepEqual(calls.slice(1), [["login", "--status"], ["usage", "--json"]]);
  assert.equal(signedIn[0].remaining, 40);
  await assert.rejects(readAntigravity(signal, { resolve, run: async () => ({ code: 2, output: "", stderr: "failure" }) }), /status is unavailable/);
  assert.deepEqual(await readAntigravity(signal, { resolve: async () => null }), []);
});
