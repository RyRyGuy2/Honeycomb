/**
 * Durable usage journal: record types and the pure projections built from them. The main process owns
 * writing; everything here is a pure function of the records so history can be replayed and audited.
 * Records never contain prompts, source files, credentials or raw CLI logs.
 */
import { periodContaining, zonedParts } from "./reset-rules.js";
import type { Period, ResetRule } from "./reset-rules.js";
import { periodEligibility } from "./capacity-learning.js";
import type { CapacitySample, FailureClass } from "./capacity-learning.js";

export const JOURNAL_VERSION = 1;

export interface Counters { input?: number; output?: number; cached?: number; costUsd?: number }

interface Base { id: string; /** Epoch ms the fact happened or was observed. */ at: number }

/** One increment of consumption. `observed` is the provider's cumulative counter, so replays cannot double count. */
export interface UsageEventRecord extends Base {
  kind: "usage"; runId: string; connector: string; model: string; accountId: string; backend: string;
  poolId: string; generation: string; delta: Counters; observed: Counters; legacy?: boolean;
}
export interface RunRecord extends Base {
  kind: "run"; connector: string; model: string; accountId: string; backend: string; poolId: string; generation: string;
  status: string; finishedAt?: number; usageComplete?: boolean; legacy?: boolean;
}
export interface ObservationRecord extends Base {
  kind: "observation"; connector: string; accountId: string; poolId: string; windowId: string; label: string;
  remainingPercent?: number; unit: string; resetAt?: number; model?: string; source: "reported" | "manual"; note?: string;
}
export interface IncidentRecord extends Base {
  kind: "incident"; runId: string; connector: string; model: string; accountId: string; poolId: string;
  failure: FailureClass; windowId?: string; snippet: string;
}
export type AdjustmentType = "manual_correction" | "external_usage" | "grant" | "reset_claimed" | "plan_migration" | "expiry" | "refund" | "generation_change";
export interface AdjustmentRecord extends Base {
  kind: "adjustment"; poolId: string; adjustment: AdjustmentType; source: "user" | "provider"; units?: number; resetAt?: number; note?: string;
}
export interface SelectionRecord extends Base {
  kind: "selection"; poolId: string; periodId: string; model: string; selectedAt: number;
  overrides: Array<{ model: string; at: number }>; mixed: boolean;
}
export interface MetaRecord extends Base { kind: "meta"; value?: string }

export type JournalRecord = UsageEventRecord | RunRecord | ObservationRecord | IncidentRecord | AdjustmentRecord | SelectionRecord | MetaRecord;
export const RECORD_KINDS = ["usage", "run", "observation", "incident", "adjustment", "selection", "meta"] as const;

export function recordKey(record: Pick<JournalRecord, "kind" | "id">) {
  return `${record.kind}:${record.id}`;
}

export function isJournalRecord(value: unknown): value is JournalRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.kind === "string" && (RECORD_KINDS as readonly string[]).includes(record.kind) &&
    typeof record.id === "string" && record.id.length > 0 && record.id.length <= 300 &&
    typeof record.at === "number" && Number.isFinite(record.at) && record.at >= 0;
}

export interface JournalIndex {
  usage: UsageEventRecord[];
  runs: Map<string, RunRecord>;
  observations: ObservationRecord[];
  incidents: IncidentRecord[];
  adjustments: AdjustmentRecord[];
  selections: Map<string, SelectionRecord>;
  meta: Map<string, MetaRecord>;
}

export function emptyIndex(): JournalIndex {
  return { usage: [], runs: new Map(), observations: [], incidents: [], adjustments: [], selections: new Map(), meta: new Map() };
}

/** Later records replace earlier ones with the same kind and id. */
export function buildIndex(records: Iterable<JournalRecord>): JournalIndex {
  const unique = new Map<string, JournalRecord>();
  for (const record of records) unique.set(recordKey(record), record);
  const index = emptyIndex();
  for (const record of unique.values()) {
    switch (record.kind) {
      case "usage": index.usage.push(record); break;
      case "run": index.runs.set(record.id, record); break;
      case "observation": index.observations.push(record); break;
      case "incident": index.incidents.push(record); break;
      case "adjustment": index.adjustments.push(record); break;
      case "selection": index.selections.set(record.id, record); break;
      case "meta": index.meta.set(record.id, record); break;
    }
  }
  const byTime = (a: Base, b: Base) => a.at - b.at || a.id.localeCompare(b.id);
  index.usage.sort(byTime); index.observations.sort(byTime); index.incidents.sort(byTime); index.adjustments.sort(byTime);
  return index;
}

export const selectionId = (poolId: string, periodId: string) => `${poolId}|${periodId}`;

/** Each plan or promotion change starts a new learning generation; old samples stay but stop mixing in. */
export function currentGeneration(index: JournalIndex, poolId: string) {
  return `g${index.adjustments.filter((adjustment) => adjustment.poolId === poolId && adjustment.adjustment === "generation_change").length}`;
}

const sum = (values: Array<number | undefined>) => values.reduce<number | undefined>(
  (total, value) => value === undefined ? total : (total ?? 0) + value, undefined);

export interface PeriodUsage {
  input?: number; output?: number; cached?: number; costUsd?: number;
  /** input + output when at least one is reported. */
  tokens?: number;
  events: number; runs: number; models: string[]; generations: string[]; legacy: boolean;
}

export function periodUsage(index: JournalIndex, query: { poolId: string; model?: string; start: number; end: number; connector?: string }): PeriodUsage {
  const events = index.usage.filter((event) => event.poolId === query.poolId && event.at >= query.start && event.at < query.end &&
    (query.model === undefined || event.model === query.model) && (query.connector === undefined || event.connector === query.connector));
  const input = sum(events.map((event) => event.delta.input));
  const output = sum(events.map((event) => event.delta.output));
  return {
    input, output, cached: sum(events.map((event) => event.delta.cached)), costUsd: sum(events.map((event) => event.delta.costUsd)),
    tokens: input === undefined && output === undefined ? undefined : (input ?? 0) + (output ?? 0),
    events: events.length, runs: new Set(events.map((event) => event.runId)).size,
    models: [...new Set(events.map((event) => event.model))], generations: [...new Set(events.map((event) => event.generation))],
    legacy: events.some((event) => event.legacy),
  };
}

export interface LearningInput {
  poolId: string;
  rule: ResetRule;
  /** The window whose exhaustion trains this pool; an incident naming another window is a competing limit. */
  windowId: string;
  now: number;
  localZone?: string;
}

/**
 * One sample per closed period and model. Samples are always produced and tagged, never silently dropped,
 * so the estimate can explain exactly which periods it used and which it excluded.
 */
export function learningSamples(index: JournalIndex, input: LearningInput): CapacitySample[] {
  const events = index.usage.filter((event) => event.poolId === input.poolId);
  const first = events[0];
  if (!first) return [];
  const created = index.meta.get("created")?.at ?? first.at;
  const samples: CapacitySample[] = [];
  let period: Period | undefined = periodContaining(input.rule, first.at, input.localZone);
  for (let guard = 0; period && period.end <= input.now && guard < 800; guard++) {
    const { start, end } = period;
    const inPeriod = events.filter((event) => event.at >= start && event.at < end);
    if (inPeriod.length) {
      const runs = [...index.runs.values()].filter((run) => run.poolId === input.poolId && run.at >= start && run.at < end);
      const models = new Set([...inPeriod.map((event) => event.model), ...runs.map((run) => run.model)]);
      const selection = index.selections.get(selectionId(input.poolId, period.id));
      const mixed = models.size > 1 || selection?.mixed === true;
      const incidents = index.incidents.filter((incident) => incident.poolId === input.poolId && incident.at >= start && incident.at < end);
      const adjustments = index.adjustments.filter((adjustment) => adjustment.poolId === input.poolId && adjustment.at >= start && adjustment.at < end);
      for (const model of new Set(inPeriod.map((event) => event.model))) {
        const mine = inPeriod.filter((event) => event.model === model);
        const value = sum(mine.map((event) => (event.delta.input ?? 0) + (event.delta.output ?? 0))) ?? 0;
        if (value <= 0) continue;
        const myRuns = runs.filter((run) => run.model === model);
        const exhaustion = incidents.filter((incident) => incident.failure === "quota_exhausted" && incident.model === model);
        const generations = new Set(mine.map((event) => event.generation));
        const eligibility = periodEligibility({
          baselineKnown: created <= start,
          generationStable: generations.size <= 1 && !adjustments.some((adjustment) => adjustment.adjustment === "generation_change" || adjustment.adjustment === "plan_migration"),
          telemetryComplete: myRuns.length > 0 && myRuns.every((run) => run.usageComplete === true) && !mine.some((event) => event.legacy),
          exhaustionConfirmed: exhaustion.length > 0,
          mixedModels: mixed,
          externalUsage: adjustments.some((adjustment) => adjustment.adjustment === "external_usage"),
          midPeriodStart: created > start,
          competingLimit: exhaustion.some((incident) => incident.windowId !== undefined && incident.windowId !== input.windowId),
          bonusGrant: adjustments.some((adjustment) => adjustment.adjustment === "grant"),
          unknownSemantics: mine.some((event) => event.legacy),
          modelUnconfirmed: !model || /^auto\b/i.test(model),
        });
        samples.push({
          id: `${input.poolId}|${period.id}|${model}`, periodId: period.id, poolId: input.poolId, model,
          generation: [...generations][0] ?? "g0", unit: "tokens", value, kind: eligibility.kind, eligible: eligibility.eligible,
          exclusionReason: eligibility.reason, endedAt: end,
        });
      }
    }
    period = periodContaining(input.rule, end, input.localZone);
  }
  return samples;
}

export interface DailyRollup {
  day: string; poolId: string; connector: string; model: string;
  input?: number; output?: number; cached?: number; costUsd?: number; runs: number;
}

export interface HistoryQuery { from?: number; to?: number; poolId?: string; connector?: string; model?: string; limit?: number }
export const MAX_HISTORY_ROWS = 1_000;

/** Bounded daily totals in the viewer's timezone; the renderer never receives raw history. */
export function dailyRollup(index: JournalIndex, query: HistoryQuery, zone: string): DailyRollup[] {
  const groups = new Map<string, { row: DailyRollup; runIds: Set<string> }>();
  for (const event of index.usage) {
    if ((query.from !== undefined && event.at < query.from) || (query.to !== undefined && event.at >= query.to) ||
        (query.poolId && event.poolId !== query.poolId) || (query.connector && event.connector !== query.connector) ||
        (query.model !== undefined && event.model !== query.model)) continue;
    const parts = zonedParts(event.at, zone);
    const day = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
    const key = `${day}|${event.poolId}|${event.connector}|${event.model}`;
    let group = groups.get(key);
    if (!group) {
      group = { row: { day, poolId: event.poolId, connector: event.connector, model: event.model, runs: 0 }, runIds: new Set() };
      groups.set(key, group);
    }
    const { row } = group;
    for (const [target, value] of [["input", event.delta.input], ["output", event.delta.output], ["cached", event.delta.cached], ["costUsd", event.delta.costUsd]] as const) {
      if (value !== undefined) row[target] = (row[target] ?? 0) + value;
    }
    group.runIds.add(event.runId);
    row.runs = group.runIds.size;
  }
  const limit = Math.min(Math.max(1, query.limit ?? MAX_HISTORY_ROWS), MAX_HISTORY_ROWS);
  return [...groups.values()].map((group) => group.row)
    .sort((a, b) => b.day.localeCompare(a.day) || a.poolId.localeCompare(b.poolId) || a.model.localeCompare(b.model))
    .slice(0, limit);
}

export function rollupCsv(rows: readonly DailyRollup[]) {
  const cell = (value: unknown) => {
    const text = value === undefined ? "" : String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return ["day,pool,connector,model,input_tokens,output_tokens,cached_tokens,cost_usd,runs",
    ...rows.map((row) => [row.day, row.poolId, row.connector, row.model, row.input, row.output, row.cached, row.costUsd, row.runs].map(cell).join(","))].join("\n") + "\n";
}

/** Recovery between the last failed call and the first later success is an interval, not an instant. */
export function recoveryInterval(index: JournalIndex, incident: IncidentRecord) {
  const success = [...index.runs.values()]
    .filter((run) => run.poolId === incident.poolId && run.model === incident.model && run.status === "completed" && run.at > incident.at)
    .sort((a, b) => a.at - b.at)[0];
  return success ? { from: incident.at, to: success.at } : undefined;
}
