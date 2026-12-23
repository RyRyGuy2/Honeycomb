import assert from "node:assert/strict";
import test from "node:test";
import {
  computeReset, describeInstant, headlinePercent, periodContaining, recoveryTime, zonedParts, zonedToUtc, HOUR_MS, DAY_MS, WEEK_MS,
} from "../dist/shared/reset-rules.js";
import { allStrategies, connectorsWithoutStrategy, resolveAccount, scheduleFor, strategyFor } from "../dist/shared/quota-registry.js";
import { CLI_PROVIDER_IDS } from "../dist/shared/contracts.js";

const LA = "America/Los_Angeles";
test("rolling recovery ignores future, zero and negative debits", () => {
  const now = Date.parse("2030-03-01T12:00:00Z");
  const result = computeReset({ kind: "rolling", durationMs: HOUR_MS }, { now, debits: [
    { at: now - 1000, amount: 1 }, { at: now + 1000, amount: 1 },
    { at: now - 500, amount: 0 }, { at: now - 400, amount: -1 },
  ] });
  assert.equal(result.nextReleaseAt, now - 1000 + HOUR_MS);
  assert.equal(result.fullRefillAt, result.nextReleaseAt);
});
// Reference instant from the plan: December 4, 2026 at 9:27:05 PM PST.
const ref = Date.parse("2026-12-05T05:27:05Z");
const at = (iso) => Date.parse(iso);
const next = (rule, now = ref, extra = {}) => computeReset(rule, { now, localTimezone: LA, ...extra });

test("the plan's section 3.1 reset dates are reproduced", () => {
  assert.equal(next({ kind: "calendar", timezone: "UTC", every: "day" }).nextResetAt, at("2026-12-06T00:00:00Z"));
  assert.equal(next({ kind: "calendar", timezone: "local", every: "day" }).nextResetAt, at("2026-12-05T08:00:00Z"));
  assert.equal(next({ kind: "calendar", timezone: "UTC", every: "week", weekday: 1 }).nextResetAt, at("2026-12-07T00:00:00Z"));
  assert.equal(next({ kind: "calendar", timezone: "UTC", every: "month", dayOfMonth: 1 }).nextResetAt, at("2027-01-01T00:00:00Z"));
  assert.equal(describeInstant(at("2026-12-06T00:00:00Z"), LA), "Dec 5, 2026, 4:00 PM PST (2026-12-06T00:00:00Z)");
});

test("account-specific windows without an anchor stay unknown rather than invented", () => {
  for (const rule of [{ kind: "anchored", durationMs: WEEK_MS }, { kind: "billing", cycle: { unit: "month" } }, { kind: "provider" }, { kind: "unknown" }]) {
    const result = next(rule);
    assert.equal(result.status, "unknown");
    assert.equal(result.nextResetAt, undefined);
  }
});

test("anchored windows advance by whole periods and handle a future anchor", () => {
  const anchor = at("2026-11-30T10:00:00Z");
  assert.equal(next({ kind: "anchored", durationMs: WEEK_MS, anchor }).nextResetAt, at("2026-12-07T10:00:00Z"));
  assert.equal(next({ kind: "anchored", durationMs: DAY_MS, anchor }).nextResetAt, at("2026-12-05T10:00:00Z"));
  const future = next({ kind: "anchored", durationMs: DAY_MS, anchor: ref + HOUR_MS });
  assert.equal(future.status, "anchor-in-future");
});

test("a session window starts only on the first qualifying request", () => {
  const rule = { kind: "session", durationMs: 5 * HOUR_MS };
  assert.equal(next(rule).status, "awaiting-start");
  assert.equal(next(rule, ref, { sessionStartedAt: ref - HOUR_MS }).nextResetAt, ref + 4 * HOUR_MS);
  assert.equal(next(rule, ref, { sessionStartedAt: ref - 6 * HOUR_MS }).status, "awaiting-start");
});

test("rolling windows release each debit at its own expiry and distinguish first release from full refill", () => {
  const rule = { kind: "rolling", durationMs: 5 * HOUR_MS };
  const result = next(rule, ref, { debits: [{ at: ref - 4 * HOUR_MS }, { at: ref - HOUR_MS }, { at: ref - 9 * HOUR_MS }] });
  assert.equal(result.nextReleaseAt, ref + HOUR_MS);
  assert.equal(result.fullRefillAt, ref + 4 * HOUR_MS);
  assert.equal(next(rule, ref, { debits: [] }).status, "idle");
  assert.equal(next(rule).status, "unknown");
});

test("billing months keep the renewal day, clamp short months and survive leap years", () => {
  const month = { kind: "billing", cycle: { unit: "month" }, timezone: "UTC" };
  assert.equal(next({ ...month, renewsAt: at("2026-12-31T00:00:00Z") }, at("2027-01-15T00:00:00Z")).nextResetAt, at("2027-01-31T00:00:00Z"));
  assert.equal(next({ ...month, renewsAt: at("2026-12-31T00:00:00Z") }, at("2027-02-01T00:00:00Z")).nextResetAt, at("2027-02-28T00:00:00Z"));
  assert.equal(next({ ...month, renewsAt: at("2027-12-31T00:00:00Z") }, at("2028-02-01T00:00:00Z")).nextResetAt, at("2028-02-29T00:00:00Z"));
  const days = { kind: "billing", cycle: { unit: "days", days: 30 }, renewsAt: at("2026-11-01T00:00:00Z") };
  assert.equal(next(days, ref).nextResetAt, at("2026-12-31T00:00:00Z"), "30-day cycles are fixed periods, not calendar months");
});

test("a reported reset that has passed awaits confirmation instead of claiming a full refill", () => {
  const passed = next({ kind: "provider", resetAt: ref - 1000 });
  assert.equal(passed.status, "awaiting-confirmation");
  assert.equal(passed.expectedResetAt, ref - 1000);
  assert.equal(passed.nextResetAt, undefined);
  assert.equal(next({ kind: "one-time", expiresAt: ref - 1 }).status, "expired");
});

test("local midnight follows daylight saving rather than a fixed 24-hour step", () => {
  const rule = { kind: "calendar", timezone: LA, every: "day" };
  // Spring forward on 2027-03-14: that local day is 23 hours long.
  const period = periodContaining(rule, at("2027-03-14T20:00:00Z"));
  assert.equal(period.end - period.start, 23 * HOUR_MS);
  const fall = periodContaining(rule, at("2027-11-07T20:00:00Z"));
  assert.equal(fall.end - fall.start, 25 * HOUR_MS);
  assert.deepEqual(zonedParts(zonedToUtc(2027, 3, 14, 0, 0, 0, LA), LA), { year: 2027, month: 3, day: 14, hour: 0, minute: 0, second: 0 });
});

test("weekly boundaries land on Monday across year ends and a changed display timezone does not move UTC anchors", () => {
  const rule = { kind: "calendar", timezone: "UTC", every: "week", weekday: 1 };
  assert.equal(next(rule, at("2026-12-31T12:00:00Z")).nextResetAt, at("2027-01-04T00:00:00Z"));
  const a = next(rule, ref, { localTimezone: "Asia/Tokyo" }).nextResetAt;
  const b = next(rule, ref, { localTimezone: LA }).nextResetAt;
  assert.equal(a, b);
});

test("the headline is the tightest known window and unknown windows make it incomplete", () => {
  assert.deepEqual(headlinePercent([{ remaining: 40 }, { remaining: 12 }]), { percent: 12, incomplete: false });
  assert.deepEqual(headlinePercent([{ remaining: 40 }, {}]), { percent: 40, incomplete: true });
  assert.deepEqual(headlinePercent([{}]), { percent: undefined, incomplete: true });
});

test("recovery needs every blocking window to be known", () => {
  const known = { kind: "provider", status: "scheduled", nextResetAt: 100 };
  const later = { kind: "rolling", status: "scheduled", nextReleaseAt: 50, fullRefillAt: 300 };
  const unknown = { kind: "unknown", status: "unknown" };
  assert.deepEqual(recoveryTime([known, later]), { known: true, at: 300 });
  assert.deepEqual(recoveryTime([known, unknown]), { known: false, at: undefined });
});

test("every registered connector has a declared strategy and new ones fail the check until given one", () => {
  assert.deepEqual(connectorsWithoutStrategy(), []);
  assert.deepEqual(connectorsWithoutStrategy([...CLI_PROVIDER_IDS, "brand-new-agent"]), ["brand-new-agent"]);
  assert.ok(strategyFor("chat:my-profile"));
  assert.equal(strategyFor("huawei").telemetry, "setup-only");
  for (const strategy of allStrategies()) {
    for (const window of strategy.windows) assert.ok(window.pool && window.label, `${strategy.id} window is described`);
  }
});

test("account pools never merge because an upstream model brand matches", () => {
  const zen = resolveAccount("opencode", "opencode/deepseek-v4");
  const go = resolveAccount("opencode", "opencode-go/kimi");
  const kilo = resolveAccount("kilo", "kilo/deepseek-v4");
  assert.notEqual(zen.poolId, go.poolId);
  assert.notEqual(zen.poolId, kilo.poolId);
  assert.equal(resolveAccount("hermes", "nous/welcome").poolId, "nous");
  assert.equal(resolveAccount("codex", "gpt-5").poolId, "codex");
});

test("schedules defer to provider-reported windows and mark unknown anchors honestly", () => {
  const opencode = scheduleFor("opencode", ref, { localTimezone: LA, reportedWindowIds: ["opencode-go:rolling", "opencode-go:weekly", "opencode-go:monthly"] });
  assert.deepEqual(opencode.map((entry) => entry.id), ["opencode:zen-daily"]);
  assert.equal(opencode[0].nextResetAt, at("2026-12-06T00:00:00Z"));
  assert.equal(opencode[0].confidence, "hypothesis");
  const claude = scheduleFor("claude", ref, { localTimezone: LA });
  assert.ok(claude.every((entry) => entry.nextResetAt === undefined));
  const copilot = scheduleFor("github-copilot", ref, { localTimezone: LA });
  assert.equal(copilot[0].nextResetAt, at("2027-01-01T00:00:00Z"));
  const freebuff = scheduleFor("freebuff", ref, { localTimezone: LA }).find((entry) => entry.id === "freebuff:daily");
  assert.equal(freebuff.nextResetAt, at("2026-12-05T08:00:00Z"));
});
