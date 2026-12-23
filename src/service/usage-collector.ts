import type { ConnectorQuota, ManualUsageObservation, Run } from "../shared/contracts.js";
import { classifyFailure, overrideDailyModel, redactSnippet, selectDailyModel } from "../shared/capacity-learning.js";
import { resolveAccount, trainingWindow } from "../shared/quota-registry.js";
import { periodContaining } from "../shared/reset-rules.js";
import { dailyRollup, selectionId } from "../shared/usage-journal.js";
import type {
  AdjustmentRecord, AdjustmentType, Counters, HistoryQuery, IncidentRecord, JournalRecord, ObservationRecord,
  RunRecord, SelectionRecord, UsageEventRecord,
} from "../shared/usage-journal.js";
import type { UsageRun, UsageWorkflow } from "./usage-budgets.js";
import type { UsageStore } from "./usage-store.js";
import { localTimeZone } from "../shared/reset-rules.js";

type UsageSource = Pick<Run, "id" | "model" | "modelOverride" | "startedAt" | "finishedAt" | "usage" | "events"> & {
  providerId: Run["providerId"] | "freebuff";
  status: string;
};

const FIELDS = [["inputTokens", "input"], ["outputTokens", "output"], ["cachedTokens", "cached"], ["costUsd", "costUsd"]] as const;

function time(value: string | undefined, fallback: number) {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Turns runs into journal records. Everything it writes is idempotent: replaying the same run, restoring
 * history at startup or re-importing a file never changes a total. Usage arrives as cumulative counters per run
 * (the provider's latest figure), so each event stores the delta from the previous reading.
 */
export function createUsageCollector(store: UsageStore, clock: () => number = Date.now) {
  const generations = new Map<string, number>();
  let generationsLoaded = false;
  /** Read lazily so the journal is loaded first; call refresh() after importing records. */
  function counts() {
    if (!generationsLoaded) {
      generations.clear();
      for (const adjustment of store.index().adjustments) {
        if (adjustment.adjustment === "generation_change") generations.set(adjustment.poolId, (generations.get(adjustment.poolId) ?? 0) + 1);
      }
      generationsLoaded = true;
    }
    return generations;
  }

  function markCreated(now: number) {
    if (!store.has("meta", "created")) store.append([{ kind: "meta", id: "created", at: now }]);
  }

  /** `force` restarts the baseline, used when a period opens without a first run of its own. */
  function seedBaseline(now = clock(), force = false) {
    if (force || !store.has("meta", "created")) store.append([{ kind: "meta", id: "created", at: now }]);
  }

  const generation = (poolId: string) => `g${counts().get(poolId) ?? 0}`;

  function handleSelection(poolId: string, model: string, startedAt: number, records: JournalRecord[]) {
    const window = trainingWindow(poolId);
    if (!window?.dailyLearning || !model) return;
    const period = periodContaining(window.rule, startedAt);
    if (!period) return;
    const id = selectionId(poolId, period.id);
    const existing = store.get("selection", id) as SelectionRecord | undefined;
    const previous = existing ? { poolId, periodId: period.id, model: existing.model, selectedAt: existing.selectedAt, overrides: existing.overrides, mixed: existing.mixed } : undefined;
    let next = selectDailyModel(previous, { poolId, periodId: period.id, model, now: startedAt });
    if (previous) {
      // Replaying older runs must not flip the selection back; only a later start can override it.
      const changedAt = Math.max(previous.selectedAt, ...previous.overrides.map((entry) => entry.at));
      if (startedAt > changedAt) next = overrideDailyModel(previous, model, startedAt);
    }
    if (!existing || next.model !== existing.model || next.mixed !== existing.mixed) {
      records.push({ kind: "selection", id, at: next.selectedAt, poolId, periodId: period.id, model: next.model, selectedAt: next.selectedAt, overrides: next.overrides, mixed: next.mixed });
    }
  }

  function recordRun(run: UsageSource) {
    const now = clock();
    const started = time(run.startedAt, now);
    const model = run.model ?? run.modelOverride ?? "";
    const connector = run.providerId;
    const account = resolveAccount(connector, model);
    const existing = store.get("run", run.id) as RunRecord | undefined;
    // History migrated from the legacy ledger has no per-event detail; it stays as the one record of that run.
    if (existing?.legacy) return;
    markCreated(now);
    const records: JournalRecord[] = [];
    // Replaying history after a plan change must not relabel old work as the new generation.
    const gen = existing?.generation ?? generation(account.poolId);
    const base = { connector, model, accountId: account.accountId, backend: account.backend, poolId: account.poolId, generation: gen };
    const finishedAt = run.finishedAt ? time(run.finishedAt, started) : undefined;
    records.push({
      kind: "run", id: run.id, at: started, ...base, status: run.status, finishedAt,
      usageComplete: run.usage.inputTokens !== undefined && run.usage.outputTokens !== undefined,
    } satisfies RunRecord);

    const observed: Counters = {};
    let events = 0;
    for (const event of [...run.events].filter((entry) => entry.type === "usage").sort((a, b) => a.sequence - b.sequence)) {
      if (event.type !== "usage") continue;
      const delta: Counters = {};
      const reading: Counters = {};
      for (const [source, target] of FIELDS) {
        const value = event[source];
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
        const before = observed[target] ?? 0;
        delta[target] = value >= before ? value - before : value;
        observed[target] = value;
        reading[target] = value;
      }
      if (!Object.keys(reading).length) continue;
      events++;
      records.push({ kind: "usage", id: `${run.id}:${event.sequence}`, at: time(event.at, started), runId: run.id, ...base, delta, observed: { ...observed } } satisfies UsageEventRecord);
    }
    if (!events && finishedAt !== undefined) {
      const total: Counters = {};
      for (const [source, target] of FIELDS) {
        const value = run.usage[source];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) total[target] = value;
      }
      if (Object.keys(total).length && !store.has("usage", `${run.id}:final`)) {
        records.push({ kind: "usage", id: `${run.id}:final`, at: finishedAt, runId: run.id, ...base, delta: total, observed: total } satisfies UsageEventRecord);
      }
    }

    if (run.status === "failed") {
      const errors = run.events.flatMap((event) => event.type === "error" ? [event.text] : []);
      const text = errors.join(" ");
      const timedOut = /timed out|timeout/i.test(text);
      const failure = classifyFailure({ text, timedOut });
      records.push({
        kind: "incident", id: run.id, at: finishedAt ?? started, runId: run.id, connector, model, accountId: account.accountId,
        poolId: account.poolId, failure,
        windowId: /\b(?:weekly|monthly|five.hour|5.hour|hourly)\b/i.test(text) ? `${account.poolId}:other-window` : trainingWindow(account.poolId)?.id,
        snippet: redactSnippet(errors.at(-1) ?? ""),
      } satisfies IncidentRecord);
    }

    handleSelection(account.poolId, model, started, records);
    store.append(records);
  }

  /** Manual handoffs still count as activity even though they cannot report tokens. */
  function recordWorkflow(workflow: UsageWorkflow) {
    for (const step of workflow.steps) {
      const definition = workflow.definition.steps.find((entry) => entry.id === step.stepId);
      if (definition?.kind !== "agent" || definition.providerId !== "freebuff" || !step.startedAt || step.status === "skipped") continue;
      recordRun({ id: `freebuff:${workflow.id}:${step.stepId}:${step.startedAt}`, providerId: "freebuff",
        model: step.detail?.startsWith("Model used: ") ? step.detail.slice(12) : definition.model ?? "",
        status: step.status, startedAt: step.startedAt, finishedAt: step.finishedAt, usage: {}, events: [] });
    }
  }

  /** Keep each distinct provider reading; an unchanged cached reading has the same id and is skipped. */
  function recordObservations(quota: ConnectorQuota) {
    if (quota.status !== "available" || quota.checkedAt === undefined) return;
    const records: JournalRecord[] = [];
    for (const window of quota.windows) {
      if (window.source === "estimated" || window.source === "manual" || window.incomplete || window.unit !== "percent") continue;
      const model = window.models?.[0] ?? "";
      const account = resolveAccount(quota.connector, model || (quota.connector === "opencode" && window.id.startsWith("opencode-go:") ? "opencode-go/x" : ""));
      records.push({
        kind: "observation", id: `${quota.connector}:${window.id}:${quota.checkedAt}`, at: quota.checkedAt, connector: quota.connector,
        accountId: account.accountId, poolId: account.poolId, windowId: window.id, label: window.label,
        remainingPercent: window.remaining, unit: window.unit, resetAt: window.resetsAt, model: model || undefined, source: "reported",
      } satisfies ObservationRecord);
    }
    if (records.length) store.append(records);
  }

  function recordManual(request: ManualUsageObservation, now = clock()) {
    const label = request.label.trim().slice(0, 120);
    if (!label) throw new Error("Describe which allowance this reading is for.");
    if (request.remainingPercent !== undefined && (!Number.isFinite(request.remainingPercent) || request.remainingPercent < 0 || request.remainingPercent > 100)) {
      throw new Error("A remaining percentage must be between 0 and 100.");
    }
    if (request.resetAt !== undefined && (!Number.isFinite(request.resetAt) || request.resetAt <= 0)) throw new Error("Enter a valid reset time.");
    if (request.remainingPercent === undefined && request.resetAt === undefined) throw new Error("Enter a remaining percentage, a reset time, or both.");
    const account = resolveAccount(request.connector, request.model ?? "");
    markCreated(now);
    store.append([{
      kind: "observation", id: `manual:${request.connector}:${now}:${Math.random().toString(36).slice(2, 8)}`, at: now,
      connector: request.connector, accountId: account.accountId, poolId: account.poolId, windowId: `manual:${label}`, label,
      remainingPercent: request.remainingPercent, unit: "percent", resetAt: request.resetAt, model: request.model || undefined,
      source: "manual", note: request.note ? redactSnippet(request.note, 300) : undefined,
    } satisfies ObservationRecord]);
  }

  function recordAdjustment(poolId: string, adjustment: AdjustmentType, fields: { units?: number; resetAt?: number; note?: string; source?: "user" | "provider" } = {}, now = clock()) {
    markCreated(now);
    if (adjustment === "generation_change") counts().set(poolId, (counts().get(poolId) ?? 0) + 1);
    store.append([{
      kind: "adjustment", id: `${poolId}:${adjustment}:${now}`, at: now, poolId, adjustment, source: fields.source ?? "user",
      units: fields.units, resetAt: fields.resetAt, note: fields.note ? redactSnippet(fields.note, 300) : undefined,
    } satisfies AdjustmentRecord]);
  }

  /** Copy the old ledger's run totals in once, as legacy history that cannot become a learning sample. */
  function importLegacy(runs: readonly UsageRun[]) {
    const now = clock();
    const records: JournalRecord[] = [];
    for (const run of runs) {
      if (store.has("run", run.id)) continue;
      const started = time(run.startedAt, now);
      const finished = run.finishedAt ? time(run.finishedAt, started) : started;
      const model = run.model ?? run.modelOverride ?? "";
      const account = resolveAccount(run.providerId, model);
      const base = { connector: run.providerId, model, accountId: account.accountId, backend: account.backend, poolId: account.poolId, generation: "legacy" };
      records.push({ kind: "run", id: run.id, at: started, ...base, status: run.status, finishedAt: finished, usageComplete: false, legacy: true });
      const total: Counters = {};
      for (const [source, target] of FIELDS) {
        const value = run.usage[source];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) total[target] = value;
      }
      if (Object.keys(total).length) records.push({ kind: "usage", id: `${run.id}:final`, at: finished, runId: run.id, ...base, delta: total, observed: total, legacy: true });
      const limit = run.events.find((event) => event.type === "error" && /free usage limit reached/i.test(event.text));
      if (limit) records.push({ kind: "incident", id: run.id, at: finished, runId: run.id, connector: run.providerId, model, accountId: account.accountId, poolId: account.poolId, failure: "quota_exhausted", snippet: "Free usage limit reached" });
    }
    if (records.length) { markCreated(now); store.append(records); }
    return records.length;
  }

  return {
    recordRun, recordWorkflow, recordObservations, recordManual, recordAdjustment, importLegacy, seedBaseline,
    refresh() { generationsLoaded = false; },
    history: (query: HistoryQuery) => dailyRollup(store.index(), query, localTimeZone()),
  };
}

export type UsageCollector = ReturnType<typeof createUsageCollector>;
