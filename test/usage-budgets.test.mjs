import assert from "node:assert/strict";
import test from "node:test";
import { estimatedQuota, parseUsageBudgets } from "../dist/service/usage-budgets.js";
import { remainingPercent } from "../dist/service/connector-quota.js";
import { restoreUsageClock, setUsageClock } from "../dist/shared/usage-clock.js";
import { createUsageLedger } from "../dist/service/usage-ledger.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupWorkerOptions, quotaApplies } from "../dist/shared/provider-usage.js";
import { blockedRoutesForCatalog } from "../dist/service/smart-route-bridge.js";

const now = Date.parse("2030-01-02T12:00:00Z");
const quota = (connector) => ({ connector, status: "unavailable", windows: [] });
const budget = (fields = {}) => ({ connector: "opencode", model: "free-model", limit: 1000, unit: "tokens",
  period: "manual", timezone: "utc", used: 0, since: now - 3600000, ...fields });
const run = (fields = {}) => ({ id: "r", providerId: "opencode", model: "free-model", status: "completed",
  startedAt: new Date(now - 1800000).toISOString(), finishedAt: new Date(now - 900000).toISOString(),
  usage: { inputTokens: 100, outputTokens: 200 }, events: [], ...fields });

test("per-model estimated credits are scoped and count reported usage once", () => {
  const result = estimatedQuota("opencode", quota("opencode"), [budget()], [run(), run({ model: "other" })], [], now);
  assert.equal(remainingPercent(result, "free-model", now), 70);
  assert.equal(remainingPercent(result, "other", now), undefined);
});

test("Copilot daily pacing is soft, rolls over at configured midnight, and counts only this period", () => {
  const config = budget({ connector: "github-copilot", model: "", unit: "requests", limit: 10,
    period: "day", since: now - 2 * 86400000, used: 10 });
  const result = estimatedQuota("github-copilot", quota("github-copilot"), [config], [run({ providerId: "github-copilot" })], [], now);
  assert.equal(result.windows[0].remaining, 90);
  assert.equal(result.windows[0].soft, true);
  assert.equal(result.windows[0].resetsAt, Date.parse("2030-01-03T00:00:00Z"));
});

test("an old OpenCode limit remains in history without blocking a retry", () => {
  const model = "opencode/free-model";
  const failure = run({ model, status: "failed", events: [{ type: "error", text: "Free usage limit reached" }] });
  const result = estimatedQuota("opencode", quota("opencode"), [], [failure], [], now);
  assert.equal(remainingPercent(result, model, now), undefined);
  assert.equal(result.observations.length, 1);
  assert.deepEqual(blockedRoutesForCatalog([{ connector: "opencode", quota: result,
    catalog: { selected: model, models: [{ id: model, available: true }] } }]), []);
  const success = run({ model, startedAt: new Date(now - 100).toISOString() });
  assert.equal(estimatedQuota("opencode", quota("opencode"), [], [failure, success], [], now).observations[0].resetObservedAt, now - 100);
  const spent = budget({ model, unit: "requests", limit: 1, used: 1 });
  assert.equal(remainingPercent(estimatedQuota("opencode", quota("opencode"), [spent], [failure], [], now), model, now), 0);
});

test("Freebuff hours count active intervals and exclude waiting, pauses and app downtime", () => {
  const step = { stepId: "s", status: "waiting", startedAt: new Date(now - 36000000).toISOString() };
  setUsageClock(step, true, now - 3600000);
  setUsageClock(step, true, now - 3500000);
  setUsageClock(step, false, now - 1800000);
  const workflow = { definition: { steps: [{ id: "s", kind: "agent", providerId: "freebuff", model: "m" }] }, steps: [step] };
  const result = estimatedQuota("freebuff", quota("freebuff"), [budget({ connector: "freebuff", model: "", unit: "hours", limit: 25 })], [], [workflow], now);
  assert.equal(result.windows.find((window) => window.unit === "hours").remaining, 24.5);
  setUsageClock(step, true, now);
  restoreUsageClock(step);
  assert.equal(step.activeIntervals.at(-1).end, now);
});

test("invalid and duplicate JSON budget configs are refused", () => {
  assert.throws(() => parseUsageBudgets([budget({ limit: -1 })]));
  assert.throws(() => parseUsageBudgets([budget(), budget()]));
});

test("missing token reports never turn into a full remaining allowance", () => {
  const result = estimatedQuota("opencode", quota("opencode"), [budget()], [run({ usage: {} })], [], now);
  assert.equal(result.windows[0].incomplete, true);
  assert.equal(remainingPercent(result, "free-model", now), undefined);
});

test("credit estimates use the model's configured conversion rather than assuming a provider allowance", () => {
  const config = budget({ unit: "credits", limit: 10, tokensPerCredit: 100 });
  const result = estimatedQuota("opencode", quota("opencode"), parseUsageBudgets([config]), [run()], [], now);
  assert.equal(result.windows.find((window) => window.unit === "credits").remaining, 7);
  assert.equal(remainingPercent(result, "free-model", now), 70);
});

test("provider budgets count usage across models without charging another OpenCode backend", () => {
  const config = budget({ provider: "opencode", model: "", limit: 1000 });
  const result = estimatedQuota("opencode", quota("opencode"), [config], [
    run({ model: "opencode/a" }), run({ model: "opencode/b" }), run({ model: "ollama/local" }),
  ], [], now);
  assert.equal(remainingPercent(result, "opencode/a", now), 40);
  assert.equal(remainingPercent(result, "opencode/b", now), 40);
  assert.equal(remainingPercent(result, "ollama/local", now), undefined);
});

test("the picker groups shared account usage into provider cards", () => {
  const choice = (connector, model) => ({ connector, model, available: true, effort: "", reason: "" });
  const groups = groupWorkerOptions([choice("codex", "a"), choice("codex", "b"), choice("opencode", "opencode/a"), choice("opencode", "opencode/b"), choice("opencode", "ollama/local")]);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].options.length, 2);
  assert.equal(groups[1].options.length, 2);
  assert.equal(quotaApplies({ id: "opencode-go:rolling" }, "opencode", "ollama/local"), false);
});

test("usage ledger survives chat deletion and reload without retaining prompt content", async () => {
  const directory = await mkdtemp(join(tmpdir(), "honeycomb-usage-"));
  try {
    const file = join(directory, "ledger.json");
    const ledger = createUsageLedger(() => file);
    ledger.recordRun(run({ prompt: "private prompt", events: [{ type: "message", text: "private response" }] }));
    await ledger.save();
    const restored = createUsageLedger(() => file);
    await restored.load();
    assert.equal(restored.runs().length, 1);
    const result = estimatedQuota("opencode", quota("opencode"), [budget()], restored.runs(), [], now);
    assert.equal(remainingPercent(result, "free-model", now), 70);
    assert.doesNotMatch(await readFile(file, "utf8"), /private prompt|private response/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
