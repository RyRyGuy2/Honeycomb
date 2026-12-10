/**
 * Explicit quota reset rules. A rule never guesses: when the anchor needed to compute a reset is missing
 * the result is "unknown" rather than an invented schedule.
 */
export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;

export type ResetRule =
  /** The provider reported the reset; `observedAt` keeps when it said so. */
  | { kind: "provider"; resetAt?: number; observedAt?: number }
  /** A date boundary in an explicit IANA timezone ("local" means this computer's zone). Weekday: 0 = Sunday. */
  | { kind: "calendar"; timezone: string; every: "day" | "week" | "month"; weekday?: number; dayOfMonth?: number }
  | { kind: "anchored"; durationMs: number; anchor?: number }
  /** Starts on the first qualifying request, never when the app opens or polls. */
  | { kind: "session"; durationMs: number }
  /** Each debit is released `durationMs` after it happened. */
  | { kind: "rolling"; durationMs: number }
  | { kind: "billing"; cycle: { unit: "month" } | { unit: "days"; days: number }; renewsAt?: number; timezone?: string }
  | { kind: "one-time"; expiresAt?: number }
  | { kind: "unknown" };

export interface ResetContext {
  now: number;
  /** Start of the current session window, when a qualifying request began one. */
  sessionStartedAt?: number;
  debits?: ReadonlyArray<{ at: number; amount?: number }>;
  /** Defaults to the computer's timezone. */
  localTimezone?: string;
}

export type ResetStatus =
  | "scheduled" | "unknown" | "none" | "expired" | "idle"
  | "awaiting-start" | "anchor-in-future" | "awaiting-confirmation";

export interface ResetComputation {
  kind: ResetRule["kind"];
  status: ResetStatus;
  /** The next moment the whole window starts over. */
  nextResetAt?: number;
  /** The first moment part of a rolling window is released. */
  nextReleaseAt?: number;
  /** The moment every counted debit has been released. */
  fullRefillAt?: number;
  /** A predicted or reported reset that has already passed but is not yet confirmed. */
  expectedResetAt?: number;
  reason?: string;
}

export interface Period {
  id: string;
  start: number;
  end: number;
}

// ---------------------------------------------------------------------------------------------
// Timezone arithmetic
// ---------------------------------------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string) {
  let value = formatters.get(zone);
  if (!value) {
    value = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    });
    formatters.set(zone, value);
  }
  return value;
}

export function isValidTimeZone(zone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function localTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function resolveZone(zone: string, local = localTimeZone()) {
  return zone === "local" ? local : zone;
}

export function zonedParts(ms: number, zone: string) {
  const parts = formatter(zone).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") % 24, minute: get("minute"), second: get("second") };
}

function offsetAt(ms: number, zone: string) {
  const parts = zonedParts(ms, zone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(ms / 1000) * 1000;
}

/** The instant at which a zone's wall clock reads this date and time. Overflowing fields roll over. */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, second: number, zone: string) {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const first = wall - offsetAt(wall, zone);
  return wall - offsetAt(first, zone);
}

interface Ymd { y: number; m: number; d: number }

function normalize(y: number, m: number, d: number): Ymd {
  const date = new Date(Date.UTC(y, m - 1, d));
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

function daysInMonth(y: number, m: number) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** A day-of-month clamped to short months, so the 31st renews on February 28 or 29. */
function monthDate(y: number, m: number, dayOfMonth: number): Ymd {
  const month = normalize(y, m, 1);
  return { y: month.y, m: month.m, d: Math.min(dayOfMonth, daysInMonth(month.y, month.m)) };
}

type CalendarRule = Extract<ResetRule, { kind: "calendar" }>;

function calendarStart(rule: CalendarRule, now: number, zone: string): Ymd {
  const parts = zonedParts(now, zone);
  if (rule.every === "day") return { y: parts.year, m: parts.month, d: parts.day };
  if (rule.every === "week") {
    const weekday = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
    return normalize(parts.year, parts.month, parts.day - (weekday - (rule.weekday ?? 1) + 7) % 7);
  }
  const dayOfMonth = rule.dayOfMonth ?? 1;
  const thisMonth = monthDate(parts.year, parts.month, dayOfMonth);
  return parts.day >= thisMonth.d ? thisMonth : monthDate(parts.year, parts.month - 1, dayOfMonth);
}

function calendarNext(rule: CalendarRule, start: Ymd): Ymd {
  if (rule.every === "day") return normalize(start.y, start.m, start.d + 1);
  if (rule.every === "week") return normalize(start.y, start.m, start.d + 7);
  return monthDate(start.y, start.m + 1, rule.dayOfMonth ?? 1);
}

const pad = (value: number) => String(value).padStart(2, "0");
const ymdText = (value: Ymd) => `${value.y}-${pad(value.m)}-${pad(value.d)}`;

/** The calendar period containing `at`: its start boundary, its end boundary and a stable identifier. */
export function calendarPeriod(rule: CalendarRule, at: number, localZone = localTimeZone()): Period {
  const zone = resolveZone(rule.timezone, localZone);
  const start = calendarStart(rule, at, zone);
  const next = calendarNext(rule, start);
  return {
    id: `${zone}:${rule.every}:${ymdText(start)}`,
    start: zonedToUtc(start.y, start.m, start.d, 0, 0, 0, zone),
    end: zonedToUtc(next.y, next.m, next.d, 0, 0, 0, zone),
  };
}

/** The period containing `at`, for rules that define fixed periods. Other rules cannot be bucketed. */
export function periodContaining(rule: ResetRule, at: number, localZone = localTimeZone()): Period | undefined {
  if (rule.kind === "calendar") return calendarPeriod(rule, at, localZone);
  if (rule.kind === "anchored" && rule.anchor !== undefined && at >= rule.anchor && rule.durationMs > 0) {
    const index = Math.floor((at - rule.anchor) / rule.durationMs);
    const start = rule.anchor + index * rule.durationMs;
    return { id: `anchor:${rule.anchor}:${index}`, start, end: start + rule.durationMs };
  }
  return undefined;
}

function nextBilling(rule: Extract<ResetRule, { kind: "billing" }>, now: number, zone: string) {
  if (rule.renewsAt === undefined) return undefined;
  if (rule.renewsAt > now) return rule.renewsAt;
  if (rule.cycle.unit === "days") {
    const span = Math.max(1, rule.cycle.days) * DAY_MS;
    return rule.renewsAt + (Math.floor((now - rule.renewsAt) / span) + 1) * span;
  }
  // Calendar months keep the renewal's local day and time; the 31st clamps in short months.
  const base = zonedParts(rule.renewsAt, zone);
  for (let months = 1; months < 1_200; months++) {
    const date = monthDate(base.year, base.month + months, base.day);
    const candidate = zonedToUtc(date.y, date.m, date.d, base.hour, base.minute, base.second, zone);
    if (candidate > now) return candidate;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------------------------

export function computeReset(rule: ResetRule, context: ResetContext): ResetComputation {
  const { now } = context;
  const local = context.localTimezone ?? localTimeZone();
  switch (rule.kind) {
    case "provider":
      if (rule.resetAt === undefined) return { kind: rule.kind, status: "unknown", reason: "The provider has not reported a reset." };
      if (rule.resetAt > now) return { kind: rule.kind, status: "scheduled", nextResetAt: rule.resetAt };
      return { kind: rule.kind, status: "awaiting-confirmation", expectedResetAt: rule.resetAt, reason: "Reported reset has passed; awaiting a fresh reading." };
    case "calendar": {
      if (!isValidTimeZone(resolveZone(rule.timezone, local))) return { kind: rule.kind, status: "unknown", reason: "Invalid timezone." };
      return { kind: rule.kind, status: "scheduled", nextResetAt: calendarPeriod(rule, now, local).end };
    }
    case "anchored": {
      if (rule.anchor === undefined || rule.durationMs <= 0) return { kind: rule.kind, status: "unknown", reason: "Needs the account's cycle anchor." };
      if (now < rule.anchor) return { kind: rule.kind, status: "anchor-in-future", nextResetAt: rule.anchor, reason: "The anchor has not been reached yet." };
      const index = Math.floor((now - rule.anchor) / rule.durationMs);
      return { kind: rule.kind, status: "scheduled", nextResetAt: rule.anchor + (index + 1) * rule.durationMs };
    }
    case "session": {
      const started = context.sessionStartedAt;
      if (started === undefined || started + rule.durationMs <= now) {
        return { kind: rule.kind, status: "awaiting-start", reason: "The window starts with the next qualifying request." };
      }
      return { kind: rule.kind, status: "scheduled", nextResetAt: started + rule.durationMs };
    }
    case "rolling": {
      if (!context.debits) return { kind: rule.kind, status: "unknown", reason: "Needs timestamped debits to know when usage is released." };
      const active = context.debits.filter((debit) => Number.isFinite(debit.at) && debit.at <= now && debit.at > now - rule.durationMs &&
        (debit.amount === undefined || (Number.isFinite(debit.amount) && debit.amount > 0))).map((debit) => debit.at).sort((a, b) => a - b);
      const first = active[0];
      const last = active.at(-1);
      if (first === undefined || last === undefined) return { kind: rule.kind, status: "idle", reason: "Nothing is waiting to be released." };
      return { kind: rule.kind, status: "scheduled", nextReleaseAt: first + rule.durationMs, fullRefillAt: last + rule.durationMs };
    }
    case "billing": {
      const zone = resolveZone(rule.timezone ?? "UTC", local);
      const next = isValidTimeZone(zone) ? nextBilling(rule, now, zone) : undefined;
      return next === undefined
        ? { kind: rule.kind, status: "unknown", reason: "Needs the billing or renewal date." }
        : { kind: rule.kind, status: "scheduled", nextResetAt: next };
    }
    case "one-time":
      return rule.expiresAt !== undefined && rule.expiresAt <= now
        ? { kind: rule.kind, status: "expired", reason: "The grant has expired and does not refill." }
        : { kind: rule.kind, status: "none", reason: "No automatic refill." };
    case "unknown":
      return { kind: rule.kind, status: "unknown", reason: "No schedule has been published or observed." };
  }
}

// ---------------------------------------------------------------------------------------------
// Several windows at once
// ---------------------------------------------------------------------------------------------

/** The headline is the tightest known window; any unknown window makes it incomplete, never full. */
export function headlinePercent(windows: ReadonlyArray<{ remaining?: number }>) {
  const known = windows.flatMap((window) => window.remaining === undefined || !Number.isFinite(window.remaining)
    ? [] : [Math.min(100, Math.max(0, window.remaining))]);
  return { percent: known.length ? Math.min(...known) : undefined, incomplete: known.length < windows.length };
}

/** When a blocked model is usable again: the latest recovery of every blocking window, if all are known. */
export function recoveryTime(blocking: readonly ResetComputation[]) {
  const times = blocking.flatMap((window) => {
    const at = window.fullRefillAt ?? window.nextResetAt;
    return at === undefined ? [] : [at];
  });
  if (times.length < blocking.length) return { known: false as const, at: undefined };
  return { known: true as const, at: times.length ? Math.max(...times) : undefined };
}

/** Both the viewer's local time and UTC, so a reset is never ambiguous. */
export function describeInstant(ms: number, zone = localTimeZone()) {
  const local = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(new Date(ms)).replace(/[\u202f\u00a0]/g, " ");
  return `${local} (${new Date(ms).toISOString().replace(".000Z", "Z")})`;
}
