import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  canTrainCapacity, capacityDrifted, classifyFailure, crossedThreshold, estimateCapacity, learnedRemaining, modelEfficiency,
  overrideDailyModel, periodEligibility, redactSnippet, selectDailyModel,
} from "../dist/shared/capacity-learning.js";
import { createUsageStore } from "../dist/service/usage-store.js";
import { createUsageCollector } from "../dist/service/usage-collector.js";
import { dailyModels, decorateQuota } from "../dist/service/usage-insights.js";
import { dailyRollup, isJournalRecord, learningSamples, rollupCsv } from "../dist/shared/usage-journal.js";
import { trainingWindow } from "../dist/shared/quota-registry.js";
import { quotaApplies } from "../dist/shared/provider-usage.js";
import { remainingPercent } from "../dist/service/connector-quota.js";
import { estimatedQuota } from "../dist/service/usage-budgets.js";

const DAY = 86_400_000;
const M = 1_000_000;
// Day boundaries are UTC midnights, matching the OpenCode free hypothesis.
const day0 = Date.parse("2030-03-01T00:00:00Z");
const sample = (id, value, endedAt, extra = {}) => ({
  id, periodId: id, poolId: "opencode:zen", model: "m", generation: "g0", unit: "tokens", value, kind: "exhausted", eligible: true, endedAt, ...extra,
});

test("failures are classified so only confirmed personal exhaustion can train capacity", () => {
  assert.equal(classifyFailure({ text: "Free usage limit reached" }), "quota_exhausted");
  assert.equal(classifyFailure({ status: 429 }), "request_rate_limited");
  assert.equal(classifyFailure({ status: 429, text: "Too many requests per minute" }), "request_rate_limited");
  assert.equal(classifyFailure({ text: "The model is overloaded, try again later" }), "capacity_unavailable");
  assert.equal(classifyFailure({ status: 401 }), "billing_or_auth");
  assert.equal(classifyFailure({ timedOut: true, text: "free usage limit reached" }), "task_timeout");
  assert.equal(classifyFailure({ cancelled: true }), "cancelled");
  assert.equal(classifyFailure({ text: "something odd" }), "unknown");
  assert.equal(canTrainCapacity("quota_exhausted"), true);
  for (const failure of ["request_rate_limited", "capacity_unavailable", "billing_or_auth", "task_timeout", "cancelled", "unknown"]) {
    assert.equal(canTrainCapacity(failure), false);
  }
});

test("a rate-limit message is not mistaken for exhausted quota", () => {
  assert.equal(classifyFailure({ status: 429, text: "Rate limit reached for requests" }), "request_rate_limited");
  assert.equal(classifyFailure({ text: "Rate limit reached for gpt-x in organization" }), "request_rate_limited");
  assert.equal(classifyFailure({ text: "Limit reached for your account credits" }), "quota_exhausted");
  assert.equal(classifyFailure({ text: "You've hit your usage limit." }), "quota_exhausted");
});

test("the plan's illustrative example: three exhausted days and 600K consumed is about 69% remaining", () => {
  const now = day0 + 10 * DAY;
  const samples = [1.8, 2.1, 2.0].map((value, index) => sample(`s${index}`, value * M, day0 + index * DAY));
  const estimate = estimateCapacity(samples, now);
  assert.equal(estimate.state, "estimated");
  assert.equal(estimate.count, 3);
  assert.ok(Math.abs(estimate.mean - 1.9667 * M) < 1_000);
  assert.equal(estimate.min, 1.8 * M);
  assert.equal(estimate.max, 2.1 * M);
  const left = learnedRemaining(estimate, 0.6 * M);
  assert.ok(Math.abs(left.percent - 69.49) < 0.05, `got ${left.percent}`);
  assert.ok(left.conservativePercent < left.percent);
});

test("learning states: none is unknown, one is provisional, three is estimated, and old or lower-bound samples are not averaged", () => {
  const now = day0 + 100 * DAY;
  assert.deepEqual(learnedRemaining(estimateCapacity([], now), 5), { state: "learning", percent: null, conservativePercent: null, remainingUnits: null, exceeded: false });
  assert.equal(estimateCapacity([sample("a", 100, now - DAY)], now).state, "provisional");
  const samples = [sample("a", 100, now - DAY), sample("b", 100, now - 2 * DAY), sample("c", 100, now - 3 * DAY)];
  assert.equal(estimateCapacity(samples, now).state, "estimated");
  const stale = estimateCapacity([sample("old", 100, now - 61 * DAY)], now);
  assert.equal(stale.state, "learning");
  const lower = estimateCapacity([sample("lb", 900, now - DAY, { kind: "lower_bound", eligible: false })], now);
  assert.equal(lower.state, "learning");
  assert.equal(lower.lowerBoundCount, 1);
  const many = Array.from({ length: 20 }, (_, index) => sample(`n${index}`, 100 + index, now - (index + 1) * DAY));
  assert.equal(estimateCapacity(many, now).count, 14);
});

test("exceeding the learned capacity stays at zero percent and is advisory, never a fabricated exhaustion", () => {
  const estimate = estimateCapacity([1, 2, 3].map((n) => sample(`s${n}`, 1000, day0 + n)), day0 + DAY);
  const over = learnedRemaining(estimate, 1500);
  assert.equal(over.percent, 0);
  assert.equal(over.exceeded, true);
  assert.equal(over.remainingUnits, 0);
});

test("period eligibility excludes mixed, external, incomplete and competing-limit periods", () => {
  const good = { baselineKnown: true, generationStable: true, telemetryComplete: true, exhaustionConfirmed: true, mixedModels: false, externalUsage: false,
    midPeriodStart: false, competingLimit: false, bonusGrant: false, unknownSemantics: false };
  assert.equal(periodEligibility(good).eligible, true);
  assert.equal(periodEligibility({ ...good, mixedModels: true }).kind, "excluded");
  assert.equal(periodEligibility({ ...good, externalUsage: true }).kind, "excluded");
  assert.equal(periodEligibility({ ...good, competingLimit: true }).kind, "excluded");
  assert.equal(periodEligibility({ ...good, bonusGrant: true }).kind, "excluded");
  assert.equal(periodEligibility({ ...good, generationStable: false }).kind, "excluded");
  assert.equal(periodEligibility({ ...good, exhaustionConfirmed: false }).kind, "lower_bound");
  assert.equal(periodEligibility({ ...good, telemetryComplete: false }).kind, "lower_bound");
  assert.equal(periodEligibility({ ...good, midPeriodStart: true }).kind, "lower_bound");
});

test("daily model selection survives, an override marks the period mixed, and a new period may choose again", () => {
  const first = selectDailyModel(undefined, { poolId: "p", periodId: "d1", model: "a", now: 1 });
  assert.equal(selectDailyModel(first, { poolId: "p", periodId: "d1", model: "b", now: 2 }).model, "a");
  const overridden = overrideDailyModel(first, "b", 3);
  assert.equal(overridden.mixed, true);
  assert.equal(overridden.overrides.length, 1);
  assert.equal(selectDailyModel(overridden, { poolId: "p", periodId: "d2", model: "c", now: 4 }).mixed, false);
});

test("thresholds notify once as they are crossed and drift needs two consistent departures", () => {
  assert.equal(crossedThreshold(100, 19), 20);
  assert.equal(crossedThreshold(19, 15), undefined);
  assert.equal(crossedThreshold(15, 9), 10);
  assert.equal(crossedThreshold(9, 0), 0);
  assert.equal(crossedThreshold(null, null), undefined);
  assert.equal(capacityDrifted([100, 100, 100, 100, 100, 100]), false);
  assert.equal(capacityDrifted([100, 100, 100, 100, 200, 210]), true);
  assert.equal(capacityDrifted([100, 100, 100, 200, 100]), false);
});

test("efficiency shows only figures whose inputs exist and redaction removes credentials", () => {
  assert.deepEqual(modelEfficiency({ completedTasks: 4 }), {});
  const figures = modelEfficiency({ tokens: 2_000_000, credits: 10, completedTasks: 4, percentUsed: 50 });
  assert.equal(figures.tokensPerPercent, 40_000);
  assert.equal(figures.creditsPerMillionTokens, 5);
  assert.equal(figures.tokensPerTask, 500_000);
  const text = redactSnippet("Authorization: Bearer sk-abcdef123456 failed; api_key=hunter2");
  assert.doesNotMatch(text, /abcdef123456|hunter2/);
});

// ---------------------------------------------------------------------------------------------
// Journal, collector and store
// ---------------------------------------------------------------------------------------------

const iso = (ms) => new Date(ms).toISOString();
function run(id, startMs, fields = {}) {
  const usage = fields.usage ?? { inputTokens: 600, outputTokens: 400 };
  return {
    id, providerId: "opencode", model: "opencode/deepseek-flash", status: "completed", startedAt: iso(startMs), finishedAt: iso(startMs + 1000),
    usage, events: fields.events ?? [{ type: "usage", ...usage, runId: id, sequence: 1, at: iso(startMs + 500) }], ...fields,
  };
}
const exhausted = (id, startMs, model = "opencode/deepseek-flash") => run(id, startMs, {
  model, status: "failed", usage: { inputTokens: 600, outputTokens: 400 },
  events: [{ type: "usage", inputTokens: 600, outputTokens: 400, runId: id, sequence: 1, at: iso(startMs + 500) },
    { type: "error", text: "Free usage limit reached", runId: id, sequence: 2, at: iso(startMs + 900) }],
});

async function fixture(t, now = () => day0) {
  const directory = await mkdtemp(join(tmpdir(), "honeycomb-journal-"));
  const file = join(directory, "journal.jsonl");
  const store = createUsageStore(() => file, () => join(directory, "backups"));
  // The store writes in the background; finish those writes, then let Windows retry a not-yet-empty directory.
  t.after(async () => {
    await store.flush().catch(() => undefined);
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  return { directory, file, store, collector: createUsageCollector(store, now) };
}

test("streamed cumulative usage is stored as deltas and a replay never double counts", async (t) => {
  const { store, collector } = await fixture(t);
  const streamed = run("r1", day0 + 1000, { usage: { inputTokens: 300, outputTokens: 120 }, events: [
    { type: "usage", inputTokens: 100, outputTokens: 40, runId: "r1", sequence: 1, at: iso(day0 + 1100) },
    { type: "usage", inputTokens: 300, outputTokens: 120, runId: "r1", sequence: 2, at: iso(day0 + 1200) },
  ] });
  collector.recordRun(streamed);
  const first = store.size();
  collector.recordRun(streamed);
  collector.recordRun(structuredClone(streamed));
  assert.equal(store.size(), first);
  const events = store.index().usage;
  assert.deepEqual(events.map((event) => event.delta.input), [100, 200]);
  assert.equal(events.reduce((total, event) => total + (event.delta.output ?? 0), 0), 120);
});

test("a run that only reports a final total keeps it once, without inventing a split", async (t) => {
  const { store, collector } = await fixture(t);
  collector.recordRun(run("r2", day0, { events: [] }));
  collector.recordRun(run("r2", day0, { events: [] }));
  const events = store.index().usage;
  assert.equal(events.length, 1);
  assert.equal(events[0].delta.input, 600);
});

test("journal survives restart, deduplicates and holds no prompt content", async (t) => {
  const { file, directory, store, collector } = await fixture(t);
  collector.recordRun({ ...run("r3", day0), prompt: "private prompt", events: [
    { type: "message", text: "private response", runId: "r3", sequence: 1, at: iso(day0) },
    { type: "usage", inputTokens: 10, outputTokens: 5, runId: "r3", sequence: 2, at: iso(day0 + 5) },
  ] });
  await store.flush();
  const text = await readFile(file, "utf8");
  assert.doesNotMatch(text, /private prompt|private response/);
  const restored = createUsageStore(() => file, () => join(directory, "backups"));
  await restored.load();
  assert.equal(restored.size(), store.size());
  assert.equal(restored.index().usage.length, 1);
});

test("a corrupt journal line is quarantined while valid history keeps working", async (t) => {
  const { file, directory, store, collector } = await fixture(t);
  collector.recordRun(run("r4", day0));
  await store.flush();
  await writeFile(file, `${await readFile(file, "utf8")}{not json\n`);
  const restored = createUsageStore(() => file, () => join(directory, "backups"));
  await restored.load();
  assert.equal(restored.health.corruptLines, 1);
  assert.ok(restored.health.quarantined);
  assert.equal(restored.index().usage.length, 1);
});

test("export and import round-trip the same totals and re-import adds nothing", async (t) => {
  const { store, collector, directory } = await fixture(t);
  collector.recordRun(run("r5", day0));
  collector.recordManual({ connector: "claude", label: "Weekly", remainingPercent: 40, resetAt: day0 + 3 * DAY }, day0);
  const exported = store.exportJson(day0);
  const other = createUsageStore(() => join(directory, "other.jsonl"), () => join(directory, "other-backups"));
  const first = other.importJson(exported);
  assert.equal(first.added, store.size());
  assert.deepEqual(other.index().usage.map((event) => event.delta), store.index().usage.map((event) => event.delta));
  assert.equal(other.importJson(exported).added, 0);
  assert.throws(() => other.importJson("{}"), /not a Honeycomb usage export/);
  const backup = await store.backup(day0);
  assert.match(backup, /usage-journal-/);
  await other.flush();
});

test("legacy ledger runs import once as legacy history that cannot become learning samples", async (t) => {
  const { store, collector } = await fixture(t);
  const legacy = [run("old", day0 - 2 * DAY), exhausted("old2", day0 - DAY)];
  assert.equal(collector.importLegacy(legacy) > 0, true);
  const size = store.size();
  assert.equal(collector.importLegacy(legacy), 0);
  assert.equal(store.size(), size);
  // Replaying a live run with the same id must not duplicate or overwrite the legacy record.
  collector.recordRun(legacy[0]);
  assert.equal(store.size(), size);
  assert.ok(store.index().usage.every((event) => event.legacy));
});

test("deleting chats or removing connectors leaves usage totals untouched", async (t) => {
  const { store, collector } = await fixture(t);
  collector.recordRun(run("keep", day0));
  const before = dailyRollup(store.index(), {}, "UTC");
  // The journal is independent of the run list: nothing the caller removes can reach it.
  assert.deepEqual(dailyRollup(store.index(), {}, "UTC"), before);
  assert.equal(before[0].input, 600);
});

test("one-model days: exhausted days become samples while a rate-limited or mixed day never does", async (t) => {
  let clock = day0;
  const { store, collector } = await fixture(t, () => clock);
  clock = day0; collector.recordRun(run("seed", day0 + 100)); // tracking starts on day 0
  // Days 1-3: one model, fully observed, each ending in a confirmed quota exhaustion.
  for (let d = 1; d <= 3; d++) {
    collector.recordRun(run(`ok${d}`, day0 + d * DAY + 1000, { usage: { inputTokens: 700, outputTokens: 500 } }));
    collector.recordRun(exhausted(`ex${d}`, day0 + d * DAY + 5000));
  }
  // Day 4: a rate limit, not quota exhaustion.
  collector.recordRun(run("rl", day0 + 4 * DAY + 1000));
  collector.recordRun({ ...run("rl2", day0 + 4 * DAY + 2000), status: "failed",
    events: [{ type: "error", text: "429 Too many requests", runId: "rl2", sequence: 1, at: iso(day0 + 4 * DAY + 2100) }], usage: { inputTokens: 600, outputTokens: 400 } });
  // Day 6: exhausted, but two models shared the day.
  collector.recordRun(run("mix", day0 + 6 * DAY + 1000, { model: "opencode/other" }));
  collector.recordRun(exhausted("mixex", day0 + 6 * DAY + 5000));
  clock = day0 + 7 * DAY + 3600_000;
  const quota = decorateQuota({ connector: "opencode", status: "unavailable", windows: [] }, store.index(), clock);
  const card = quota.learning.find((entry) => entry.model === "opencode/deepseek-flash");
  assert.equal(card.state, "estimated");
  assert.equal(card.samples, 3, "only the three single-model exhausted days count");
  assert.equal(store.index().incidents.filter((incident) => incident.failure === "request_rate_limited").length, 1);
  assert.equal(card.periodEndsAt, day0 + 8 * DAY);
  assert.ok(card.meanTokens >= 2_199.9 && card.meanTokens <= 2_200.1, `each day used 1200 tokens of work plus 1000 in the run that hit the limit`);
  assert.equal(card.exceeded, false);
});

test("learned estimates are advisory and never block or rank routing", async (t) => {
  let clock = day0;
  const { store, collector } = await fixture(t, () => clock);
  collector.seedBaseline(day0);
  for (let d = 1; d <= 3; d++) {
    collector.recordRun(run(`ok${d}`, day0 + d * DAY + 1000, { usage: { inputTokens: 700, outputTokens: 500 } }));
    collector.recordRun(exhausted(`ex${d}`, day0 + d * DAY + 5000));
  }
  clock = day0 + 4 * DAY + 1000;
  collector.recordRun(run("today", clock, { usage: { inputTokens: 300, outputTokens: 300 } }));
  const quota = decorateQuota({ connector: "opencode", status: "unavailable", windows: [] }, store.index(), clock + 5000);
  const card = quota.learning.find((entry) => entry.model === "opencode/deepseek-flash");
  assert.ok(card, "today's model has a learning card");
  assert.equal(card.state, "estimated");
  assert.equal(card.samples, 3);
  const learned = quota.windows.find((window) => window.id.startsWith("learned:"));
  assert.ok(learned && learned.advisory === true && learned.source === "estimated");
  assert.equal(remainingPercent(quota, "opencode/deepseek-flash", clock + 5000), undefined);
  assert.deepEqual(dailyModels(store.index(), clock + 5000), { "opencode:zen": "opencode/deepseek-flash" });

  const budget = { connector: "opencode", model: "", limit: 1000, unit: "tokens", period: "manual", timezone: "utc", used: 0, since: day0 };
  const withBudget = decorateQuota(estimatedQuota("opencode", { connector: "opencode", status: "unavailable", windows: [] }, [budget], [], [], clock), store.index(), clock);
  assert.equal(withBudget.windows.find((window) => window.id === "local-budget:0").advisory, true, "a local budget estimate is advisory");
  const reported = decorateQuota({ connector: "codex", status: "available", checkedAt: clock, windows: [
    { id: "codex:primary", label: "Codex · 5h", remaining: 12, unit: "percent", resetsAt: clock + 3_600_000 },
  ] }, store.index(), clock);
  assert.equal(reported.windows[0].advisory, undefined, "a provider-reported window still blocks");
});

test("manual readings are labelled manual, advisory and expire; unknown stays unknown", async (t) => {
  const { store, collector } = await fixture(t);
  assert.throws(() => collector.recordManual({ connector: "claude", label: "Weekly" }), /percentage, a reset time, or both/);
  assert.throws(() => collector.recordManual({ connector: "claude", label: "Weekly", remainingPercent: 140 }), /between 0 and 100/);
  collector.recordManual({ connector: "claude", label: "Weekly", remainingPercent: 35, resetAt: day0 + 2 * DAY }, day0);
  const quota = decorateQuota({ connector: "claude", status: "unavailable", windows: [] }, store.index(), day0 + DAY);
  const window = quota.windows.find((entry) => entry.source === "manual");
  assert.equal(window.remaining, 35);
  assert.equal(window.advisory, true);
  assert.equal(quota.windows.length, 1);
  const after = decorateQuota({ connector: "claude", status: "unavailable", windows: [] }, store.index(), day0 + 3 * DAY);
  assert.equal(after.windows.length, 0);
  assert.ok(after.schedule.every((entry) => entry.nextResetAt === undefined), "a past reading does not invent another cycle");
});

test("history is bounded and exports to CSV", async (t) => {
  const { store, collector } = await fixture(t);
  collector.recordRun(run("h1", day0));
  collector.recordRun(run("h2", day0 + DAY));
  const rows = dailyRollup(store.index(), { limit: 1 }, "UTC");
  assert.equal(rows.length, 1);
  const csv = rollupCsv(dailyRollup(store.index(), {}, "UTC"));
  assert.match(csv, /^day,pool,connector,model,input_tokens/);
  assert.equal(csv.trim().split("\n").length, 3);
});

test("malformed typed journal records are rejected before projections or import can crash", async (t) => {
  const { store } = await fixture(t);
  const invalid = [
    { kind: "usage", id: "bad", at: day0 },
    { kind: "selection", id: "bad", at: day0, poolId: "p", periodId: "d", model: "m", selectedAt: day0, mixed: false, overrides: [null] },
    { kind: "observation", id: "bad", at: day0, connector: "c", accountId: "a", poolId: "p", windowId: "w", label: "L", unit: "percent", remainingPercent: -5, source: "manual" },
  ];
  for (const record of invalid) assert.equal(isJournalRecord(record), false);
  const result = store.importJson(JSON.stringify({ format: "honeycomb-usage-export", version: 1, records: invalid }));
  assert.deepEqual(result, { added: 0, rejected: 3 });
  assert.equal(store.index().usage.length, 0);
  assert.throws(() => store.importJson("null"), /not a Honeycomb usage export/);
});

test("an older import cannot replace a live cumulative reading or completed status", async (t) => {
  const { store, collector } = await fixture(t);
  collector.recordRun(run("live", day0, { status: "running", finishedAt: undefined }));
  const old = store.exportJson();
  collector.recordRun(run("live", day0, { usage: { inputTokens: 1200, outputTokens: 800 } }));
  const before = store.exportJson(day0);
  assert.equal(store.importJson(old).added, 0);
  assert.equal(store.exportJson(day0), before);
});

test("mixed-model usage suppresses live percentages, including when the selection record is absent", async (t) => {
  const { store, collector } = await fixture(t);
  collector.seedBaseline(day0);
  for (let d = 1; d <= 3; d++) collector.recordRun(exhausted(`day${d}`, day0 + d * DAY + 1000));
  const now = day0 + 4 * DAY + 5000;
  collector.recordRun(run("one", now - 3000));
  collector.recordRun(run("two", now - 1000, { model: "opencode/other" }));
  const index = store.index();
  index.selections.clear();
  const quota = decorateQuota({ connector: "opencode", status: "unavailable", windows: [] }, index, now);
  const learned = quota.learning.find((card) => card.model === "opencode/deepseek-flash");
  assert.equal(learned.samples, 3);
  assert.equal(learned.mixedModels, true);
  assert.equal(learned.percentRemaining, null);
  assert.equal(quota.windows.some((window) => window.id.startsWith("learned:")), false);
});

test("replaying a run after a generation change preserves its original learning generation", async (t) => {
  const { store, collector } = await fixture(t);
  const old = run("old-generation", day0);
  collector.recordRun(old);
  collector.recordAdjustment("opencode:zen", "generation_change", {}, day0 + DAY);
  collector.recordRun(old);
  collector.recordRun(run("new-generation", day0 + 2 * DAY));
  assert.equal(store.index().runs.get(old.id).generation, "g0");
  assert.equal(store.index().usage.find((entry) => entry.runId === old.id).generation, "g0");
  assert.equal(store.index().runs.get("new-generation").generation, "g1");
});

test("manual readings with the same label retain their model and backend scope", async (t) => {
  const { store, collector } = await fixture(t);
  collector.recordManual({ connector: "opencode", model: "opencode/a", label: "Daily", remainingPercent: 20 }, day0);
  collector.recordManual({ connector: "opencode", model: "opencode/b", label: "Daily", remainingPercent: 80 }, day0 + 1);
  collector.recordManual({ connector: "opencode", label: "Shared", remainingPercent: 40 }, day0 + 2);
  const quota = decorateQuota({ connector: "opencode", status: "unavailable", windows: [] }, store.index(), day0 + 5);
  assert.equal(quota.windows.length, 3);
  const shared = quota.windows.find((window) => window.label === "Shared");
  assert.equal(quotaApplies(shared, "opencode", "opencode/a"), true);
  assert.equal(quotaApplies(shared, "opencode", "opencode-go/a"), false);
});

test("a reset-only manual reading is visible and remains awaiting confirmation after its timestamp", async (t) => {
  const { store, collector } = await fixture(t);
  collector.recordManual({ connector: "claude", label: "Weekly", resetAt: day0 + DAY }, day0);
  const raw = { connector: "claude", status: "unavailable", windows: [] };
  const before = decorateQuota(raw, store.index(), day0 + 1000);
  assert.equal(before.windows.length, 0, "no percentage was reported");
  assert.equal(before.schedule.find((entry) => entry.id.startsWith("manual-reset:")).nextResetAt, day0 + DAY);
  const after = decorateQuota(raw, store.index(), day0 + DAY + 1000);
  const reset = after.schedule.find((entry) => entry.id.startsWith("manual-reset:"));
  assert.equal(reset.status, "awaiting-confirmation");
  assert.equal(reset.expectedResetAt, day0 + DAY);
});

test("weekly exhaustion and global shortages cannot train a daily allowance", async (t) => {
  const { store, collector } = await fixture(t);
  collector.seedBaseline(day0);
  const failed = exhausted("weekly", day0 + DAY + 1000);
  failed.events.at(-1).text = "Weekly limit reached";
  collector.recordRun(failed);
  assert.equal(classifyFailure({ text: "Service-wide daily quota exhausted" }), "capacity_unavailable");
  assert.equal(classifyFailure({ text: "Read your daily limit in settings" }), "unknown");
  assert.equal(classifyFailure({ status: 401, text: "Quota exhausted" }), "billing_or_auth");
  const window = trainingWindow("opencode:zen");
  const samples = learningSamples(store.index(), { poolId: window.pool, rule: window.rule, windowId: window.id, now: day0 + 3 * DAY });
  assert.equal(samples[0].eligible, false);
  assert.match(samples[0].exclusionReason, /shorter window/);
});

test("recent capacity still learns after more than 800 days of saved history", async (t) => {
  const { store, collector } = await fixture(t);
  collector.seedBaseline(day0);
  collector.recordRun(run("first-ever", day0 + 100));
  collector.recordRun(exhausted("recent", day0 + 900 * DAY + 100));
  const quota = decorateQuota({ connector: "opencode", status: "unavailable", windows: [] }, store.index(), day0 + 901 * DAY);
  assert.equal(quota.learning[0].samples, 1);
});

test("history includes unreported runs, hourly buckets and every page after the first thousand rows", async (t) => {
  const { store, collector } = await fixture(t);
  collector.recordRun(run("no-report", day0, { usage: {}, events: [] }));
  const template = store.index().runs.get("no-report");
  store.append(Array.from({ length: 1002 }, (_, n) => ({ ...template, id: `history${n}`, model: `model-${n}` })));
  const first = dailyRollup(store.index(), { limit: 1000, granularity: "hour" }, "UTC");
  const second = dailyRollup(store.index(), { limit: 1000, offset: 1000, granularity: "hour" }, "UTC");
  assert.equal(first.length, 1000);
  assert.equal(second.length, 3);
  assert.equal(first[0].bucketAt, day0);
  assert.equal([...first, ...second].reduce((sum, row) => sum + row.runs, 0), 1003);
  assert.equal(new Set([...first, ...second].map((row) => row.model)).size, 1003);
  assert.equal(rollupCsv([...first, ...second]).trim().split("\n").length, 1004);
});

test("manual Freebuff handoffs persist without inventing token telemetry or double-counting replay", async (t) => {
  const { store, collector } = await fixture(t);
  const workflow = { id: "workflow", definition: { steps: [{ id: "worker", kind: "agent", providerId: "freebuff", model: "m" }] },
    steps: [{ stepId: "worker", status: "completed", startedAt: iso(day0), finishedAt: iso(day0 + 1000) }] };
  collector.recordWorkflow(workflow);
  collector.recordWorkflow(workflow);
  const history = collector.history({});
  assert.equal(history.length, 1);
  assert.equal(history[0].connector, "freebuff");
  assert.equal(history[0].runs, 1);
  assert.equal(history[0].input, undefined);
  assert.equal(store.index().usage.length, 0);
});

test("flush reports disk failure and a later write recovers all in-memory records", async (t) => {
  t.mock.method(console, "error", () => {});
  const { directory, store } = await fixture(t);
  const blocker = join(directory, "blocker");
  await writeFile(blocker, "file, not a directory");
  let path = join(blocker, "journal.jsonl");
  const failing = createUsageStore(() => path, () => join(directory, "backups"));
  failing.append([{ kind: "meta", id: "first", at: day0 }]);
  await assert.rejects(failing.flush());
  path = join(directory, "recovered.jsonl");
  failing.append([{ kind: "meta", id: "second", at: day0 }]);
  await failing.flush();
  const restored = createUsageStore(() => path, () => join(directory, "backups"));
  await restored.load();
  assert.equal(restored.size(), 2);
  await store.flush();
});
