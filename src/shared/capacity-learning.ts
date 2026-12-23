/**
 * Pure logic for learning an unpublished allowance from normal work. Nothing here invents a limit:
 * with too little evidence the answer is "learning" and the remaining percentage is unknown.
 */

export type FailureClass =
  | "quota_exhausted" | "request_rate_limited" | "capacity_unavailable"
  | "billing_or_auth" | "task_timeout" | "cancelled" | "unknown";

/** Product defaults for the estimator, not provider rules. */
export const ESTIMATOR = {
  version: 1,
  maxSamples: 14,
  maxAgeMs: 60 * 86_400_000,
  /** Three or more comparable exhausted periods enable the ordinary estimated percentage. */
  minSamples: 3,
  warningThresholds: [20, 10, 0],
} as const;

const QUOTA = /free usage limit reached|usage limit (?:reached|exceeded)|(?:quota|credits?|allowance|tokens?) (?:has been |have been |is |are )?(?:exceeded|exhausted|depleted|used up|spent)|out of (?:credits|quota|tokens)|insufficient (?:quota|credits|balance)|(?:daily|monthly|weekly) (?:limit|quota) (?:reached|exceeded|exhausted)|(?<!rate )limit reached for (?:your )?(?:account|plan|credits|quota|tokens)|\bhit (?:your|the) (?:usage|plan|quota) limit\b/i;
const BILLING = /unauthori[sz]ed|invalid api key|incorrect api key|authentication|payment|billing|forbidden|not signed in|please (?:log|sign) in|subscription (?:required|expired)/i;
const RATE = /rate.?limit|too many requests|requests? per (?:second|minute|hour)|slow down|retry.after/i;
const CAPACITY = /overloaded|at capacity|capacity|temporarily unavailable|service unavailable|high demand|try again later|bad gateway|gateway timeout/i;

/**
 * HTTP 429 alone is not evidence of a daily token limit: only explicit quota wording is classified as
 * exhaustion. Global shortages, overload, timeouts and shorter-window limits never train capacity.
 */
export function classifyFailure(input: { text?: string; status?: number; cancelled?: boolean; timedOut?: boolean }): FailureClass {
  if (input.cancelled) return "cancelled";
  if (input.timedOut) return "task_timeout";
  const text = input.text ?? "";
  if (/\b(?:global|service.wide|shared capacity)\b/i.test(text) && /limit|quota|capacity|exhausted/i.test(text)) return "capacity_unavailable";
  if (input.status === 401 || input.status === 402 || input.status === 403 || BILLING.test(text)) return "billing_or_auth";
  if (QUOTA.test(text)) return "quota_exhausted";
  if (input.status === 429 || RATE.test(text)) return "request_rate_limited";
  if (input.status === 503 || input.status === 529 || input.status === 502 || input.status === 504 || CAPACITY.test(text)) return "capacity_unavailable";
  return "unknown";
}

/** Only a confirmed personal quota exhaustion can contribute to a capacity sample. */
export function canTrainCapacity(failure: FailureClass) {
  return failure === "quota_exhausted";
}

export interface PeriodFacts {
  baselineKnown: boolean;
  generationStable: boolean;
  telemetryComplete: boolean;
  exhaustionConfirmed: boolean;
  mixedModels: boolean;
  externalUsage: boolean;
  midPeriodStart: boolean;
  competingLimit: boolean;
  bonusGrant: boolean;
  unknownSemantics: boolean;
  /** Auto-routed runs whose real model was never confirmed. */
  modelUnconfirmed?: boolean;
}

export type SampleKind = "exhausted" | "lower_bound" | "excluded";

export function periodEligibility(facts: PeriodFacts): { kind: SampleKind; eligible: boolean; reason?: string } {
  const excluded =
    facts.mixedModels ? "Several models shared the period."
    : facts.modelUnconfirmed ? "The actual model was not confirmed."
    : facts.externalUsage ? "Usage outside Honeycomb was recorded."
    : facts.bonusGrant ? "A bonus or grant changed the allowance."
    : facts.competingLimit ? "A shorter window limited work first."
    : facts.unknownSemantics ? "Input and output token meaning is unknown."
    : !facts.generationStable ? "The plan, model or promotion changed."
    : undefined;
  if (excluded) return { kind: "excluded", eligible: false, reason: excluded };
  if (!facts.exhaustionConfirmed) return { kind: "lower_bound", eligible: false, reason: "The allowance was not exhausted, so this is only a lower bound." };
  if (!facts.baselineKnown || facts.midPeriodStart) return { kind: "lower_bound", eligible: false, reason: "Tracking began after the period started." };
  if (!facts.telemetryComplete) return { kind: "lower_bound", eligible: false, reason: "Some runs did not report token usage." };
  return { kind: "exhausted", eligible: true };
}

export interface CapacitySample {
  id: string;
  periodId: string;
  poolId: string;
  model: string;
  /** Plan, promotion and estimator generation: samples from different generations never mix. */
  generation: string;
  unit: "tokens" | "requests" | "credits";
  value: number;
  kind: SampleKind;
  eligible: boolean;
  exclusionReason?: string;
  endedAt: number;
}

export type EstimateState = "learning" | "provisional" | "estimated";

export interface CapacityEstimate {
  state: EstimateState;
  /** Eligible exhausted periods used. */
  count: number;
  mean?: number;
  min?: number;
  max?: number;
  /** The lowest observed capacity, for an optional cautious planning percentage. */
  conservative?: number;
  sampleIds: string[];
  lowerBoundCount: number;
  newestAt?: number;
  oldestAt?: number;
  estimatorVersion: number;
}

/**
 * Arithmetic mean of the most recent eligible exhausted periods, no older than the age limit.
 * Older observations stay in storage; they simply stop influencing the estimate.
 */
export function estimateCapacity(samples: readonly CapacitySample[], now: number, options: { maxSamples?: number; maxAgeMs?: number; minSamples?: number } = {}): CapacityEstimate {
  const maxSamples = options.maxSamples ?? ESTIMATOR.maxSamples;
  const maxAge = options.maxAgeMs ?? ESTIMATOR.maxAgeMs;
  const minSamples = options.minSamples ?? ESTIMATOR.minSamples;
  const fresh = samples.filter((sample) => now - sample.endedAt <= maxAge);
  const used = fresh.filter((sample) => sample.eligible && sample.kind === "exhausted" && sample.value > 0)
    .sort((a, b) => b.endedAt - a.endedAt).slice(0, maxSamples);
  const lowerBoundCount = fresh.filter((sample) => sample.kind === "lower_bound").length;
  if (!used.length) return { state: "learning", count: 0, sampleIds: [], lowerBoundCount, estimatorVersion: ESTIMATOR.version };
  const values = used.map((sample) => sample.value);
  const mean = values.reduce((total, value) => total + value, 0) / values.length;
  return {
    state: used.length >= minSamples ? "estimated" : "provisional", count: used.length, mean,
    min: Math.min(...values), max: Math.max(...values), conservative: Math.min(...values),
    sampleIds: used.map((sample) => sample.id), lowerBoundCount,
    newestAt: Math.max(...used.map((sample) => sample.endedAt)), oldestAt: Math.min(...used.map((sample) => sample.endedAt)),
    estimatorVersion: ESTIMATOR.version,
  };
}

export interface LearnedRemaining {
  state: EstimateState;
  /** Null while learning: never a default full balance. */
  percent: number | null;
  conservativePercent: number | null;
  remainingUnits: number | null;
  /** Usage passed the learned average without the provider stopping: advisory only, never a hard block. */
  exceeded: boolean;
}

export function learnedRemaining(estimate: CapacityEstimate, consumed: number): LearnedRemaining {
  const capacity = estimate.mean;
  if (estimate.state === "learning" || capacity === undefined || capacity <= 0 || !Number.isFinite(consumed) || consumed < 0) {
    return { state: estimate.state, percent: null, conservativePercent: null, remainingUnits: null, exceeded: false };
  }
  const percent = (value: number) => Math.min(100, Math.max(0, 100 * (value - consumed) / value));
  const conservative = estimate.conservative;
  return {
    state: estimate.state, percent: percent(capacity),
    conservativePercent: conservative !== undefined && conservative > 0 ? percent(conservative) : null,
    remainingUnits: Math.max(0, capacity - consumed), exceeded: consumed > capacity,
  };
}

/** One notification per threshold per window: the highest threshold newly crossed, if any. */
export function crossedThreshold(previous: number | null | undefined, current: number | null | undefined, thresholds: readonly number[] = ESTIMATOR.warningThresholds) {
  if (current === null || current === undefined) return undefined;
  const before = previous ?? 100;
  return [...thresholds].sort((a, b) => b - a).find((threshold) => before > threshold && current <= threshold);
}

/**
 * Backtest: when the two most recent exhausted capacities both differ from the earlier mean by more than
 * the tolerance in the same direction, the allowance probably changed and a new generation should start.
 */
export function capacityDrifted(chronologicalValues: readonly number[], tolerance = 0.4) {
  if (chronologicalValues.length < 5) return false;
  const earlier = chronologicalValues.slice(0, -2);
  const mean = earlier.reduce((total, value) => total + value, 0) / earlier.length;
  if (mean <= 0) return false;
  const [one, two] = chronologicalValues.slice(-2) as [number, number];
  const high = (value: number) => value > mean * (1 + tolerance);
  const low = (value: number) => value < mean * (1 - tolerance);
  return (high(one) && high(two)) || (low(one) && low(two));
}

export interface DailyModelSelection {
  poolId: string;
  periodId: string;
  model: string;
  selectedAt: number;
  overrides: Array<{ model: string; at: number }>;
  /** An override makes the period mixed-model, so it is excluded from simple per-model averages. */
  mixed: boolean;
}

/** The first eligible model chosen in a period becomes that period's model and survives restarts. */
export function selectDailyModel(existing: DailyModelSelection | undefined, request: { poolId: string; periodId: string; model: string; now: number }): DailyModelSelection {
  if (existing && existing.poolId === request.poolId && existing.periodId === request.periodId) return existing;
  return { poolId: request.poolId, periodId: request.periodId, model: request.model, selectedAt: request.now, overrides: [], mixed: false };
}

export function overrideDailyModel(selection: DailyModelSelection, model: string, now: number): DailyModelSelection {
  if (selection.model === model) return selection;
  return { ...selection, model, overrides: [...selection.overrides, { model, at: now }], mixed: true };
}

export interface Efficiency {
  tokensPerPercent?: number;
  tasksPerPercent?: number;
  creditsPerMillionTokens?: number;
  tokensPerTask?: number;
}

/** Only the figures whose inputs are present: a missing counter is absent, never zero. */
export function modelEfficiency(input: { tokens?: number; credits?: number; completedTasks: number; percentUsed?: number }): Efficiency {
  const result: Efficiency = {};
  const { tokens, credits, completedTasks, percentUsed } = input;
  if (tokens !== undefined && percentUsed !== undefined && percentUsed > 0) result.tokensPerPercent = tokens / percentUsed;
  if (percentUsed !== undefined && percentUsed > 0 && completedTasks > 0) result.tasksPerPercent = completedTasks / percentUsed;
  if (credits !== undefined && tokens !== undefined && tokens > 0) result.creditsPerMillionTokens = credits / (tokens / 1_000_000);
  if (tokens !== undefined && completedTasks > 0) result.tokensPerTask = tokens / completedTasks;
  return result;
}

/** Remove credentials and authorization material before anything diagnostic is stored. */
export function redactSnippet(text: string, max = 200) {
  return text
    .replace(/\bbearer\s+[\w.~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(api[_-]?key|authorization|password|secret|token|cookie)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|xox[a-z])[-_][\w-]{8,}/gi, "[redacted]")
    .replace(/[\u0000-\u001f]+/g, " ")
    .slice(0, max);
}
