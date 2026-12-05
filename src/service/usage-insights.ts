import type { ConnectorQuota, LearningCard, QuotaWindow } from "../shared/contracts.js";
import { estimateCapacity, learnedRemaining } from "../shared/capacity-learning.js";
import { scheduleFor, trainingWindow } from "../shared/quota-registry.js";
import { computeReset, periodContaining } from "../shared/reset-rules.js";
import {
  currentGeneration, learningSamples, periodUsage, selectionId,
} from "../shared/usage-journal.js";
import type { JournalIndex, ObservationRecord } from "../shared/usage-journal.js";

/** Pools with an unpublished daily allowance that learn from normal work. */
const LEARNING_POOLS = ["opencode:zen"] as const;

const MANUAL_MAX_AGE_MS = 14 * 86_400_000;

/** The model pinned for each learning pool's current period, so new tasks in that pool keep using it. */
export function dailyModels(index: JournalIndex, now: number): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const poolId of LEARNING_POOLS) {
    const window = trainingWindow(poolId);
    const period = window && periodContaining(window.rule, now);
    const selection = period && index.selections.get(selectionId(poolId, period.id));
    if (selection) pins[poolId] = selection.model;
  }
  return pins;
}

function learningCards(index: JournalIndex, connector: string, now: number): LearningCard[] {
  const cards: LearningCard[] = [];
  // Every free model in the pool is listed so a partially reported day is visible, not silently missing.
  const knownModels = (poolId: string) => index.usage.filter((event) => event.poolId === poolId).map((event) => event.model);
  for (const poolId of LEARNING_POOLS) {
    if (!poolId.startsWith(`${connector}:`)) continue;
    const window = trainingWindow(poolId);
    if (!window?.dailyLearning) continue;
    const period = periodContaining(window.rule, now);
    if (!period) continue;
    const generation = currentGeneration(index, poolId);
    const samples = learningSamples(index, { poolId, rule: window.rule, windowId: window.id, now });
    const selection = index.selections.get(selectionId(poolId, period.id));
    const today = index.usage.filter((event) => event.poolId === poolId && event.at >= period.start && event.at < period.end);
    const poolRuns = [...index.runs.values()].filter((run) => run.poolId === poolId && run.at >= period.start && run.at < period.end);
    const mixedModels = selection?.mixed === true || new Set([...today.map((event) => event.model), ...poolRuns.map((run) => run.model)]).size > 1;
    const models = new Set<string>([...samples.map((sample) => sample.model), ...today.map((event) => event.model), ...knownModels(poolId)]);
    for (const model of models) {
      if (!model) continue;
      const mine = samples.filter((sample) => sample.model === model && sample.generation === generation);
      const estimate = estimateCapacity(mine, now);
      const usage = periodUsage(index, { poolId, model, start: period.start, end: period.end });
      const todaysRuns = [...index.runs.values()].filter((run) => run.poolId === poolId && run.model === model && run.at >= period.start && run.at < period.end);
      const incompleteUsage = todaysRuns.some((run) => run.usageComplete !== true);
      const remaining = learnedRemaining(estimate, usage.tokens ?? 0);
      const reasons = new Map<string, number>();
      for (const sample of samples) {
        if (sample.model === model && sample.kind === "excluded" && sample.exclusionReason) reasons.set(sample.exclusionReason, (reasons.get(sample.exclusionReason) ?? 0) + 1);
      }
      cards.push({
        poolId, model, state: estimate.state, samples: estimate.count, meanTokens: estimate.mean, minTokens: estimate.min, maxTokens: estimate.max,
        consumedTokens: usage.tokens, percentRemaining: mixedModels ? null : remaining.percent, conservativePercent: mixedModels ? null : remaining.conservativePercent,
        exceeded: remaining.exceeded, incompleteUsage, lowerBounds: estimate.lowerBoundCount,
        exclusions: [...reasons].map(([reason, count]) => ({ reason, count })),
        selectedModel: selection?.model, mixedModels,
        periodEndsAt: period.end, sampleIds: estimate.sampleIds,
      });
    }
  }
  return cards;
}

function learnedWindow(card: LearningCard): QuotaWindow | undefined {
  if (card.percentRemaining === null) return undefined;
  const range = card.minTokens !== undefined && card.maxTokens !== undefined ? `, observed range ${compact(card.minTokens)}-${compact(card.maxTokens)}` : "";
  const label = card.exceeded ? "Exceeded learned capacity; provider still working" : `${card.state === "provisional" ? "Provisional" : "Estimated"}, ${card.samples} exhausted ${card.samples === 1 ? "day" : "days"}${range}`;
  return {
    id: `learned:${card.poolId}:${card.model}`, label: `${card.model} · learned daily capacity`, remaining: card.percentRemaining, unit: "percent",
    models: [card.model], source: "estimated", advisory: true, resetsAt: card.periodEndsAt,
    detail: card.incompleteUsage ? `At most this much remains; some usage was not reported. ${label}` : label,
  };
}

function compact(value: number) {
  return value >= 1_000_000 ? `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M` : value >= 1_000 ? `${Math.round(value / 1_000)}K` : String(Math.round(value));
}

function manualReadings(index: JournalIndex, connector: string, now: number): ObservationRecord[] {
  const latest = new Map<string, ObservationRecord>();
  for (const record of index.observations) {
    if (record.source === "manual" && record.connector === connector) latest.set(`${record.poolId}:${record.model ?? ""}:${record.windowId}`, record);
  }
  return [...latest.values()].filter((record) => now - record.at <= MANUAL_MAX_AGE_MS);
}

function manualWindows(index: JournalIndex, connector: string, now: number): QuotaWindow[] {
  return manualReadings(index, connector, now).flatMap((record): QuotaWindow[] => {
    if (record.remainingPercent === undefined || (record.resetAt !== undefined && record.resetAt <= now)) return [];
    return [{
      id: `manual:${record.poolId}:${record.model ?? ""}:${record.windowId}`, label: record.label, remaining: record.remainingPercent, unit: "percent", resetsAt: record.resetAt,
      provider: connector === "opencode" ? record.accountId.slice("opencode:".length) : undefined,
      models: record.model ? [record.model] : undefined, source: "manual", advisory: true,
      detail: `Entered ${new Date(record.at).toISOString()}${record.note ? `: ${record.note}` : ""}`,
    }];
  });
}

/** Adds the calculated reset schedule, learned estimates and manual readings. Reported windows are untouched. */
export function decorateQuota(quota: ConnectorQuota, index: JournalIndex, now: number): ConnectorQuota {
  const reported = quota.windows.filter((window) => window.source === undefined || window.source === "reported").map((window) => window.id);
  const learning = learningCards(index, quota.connector, now);
  // Only a learned estimate is advisory. A provider-confirmed exhaustion or a local budget still blocks.
  const added = [...learning.flatMap((card) => learnedWindow(card) ?? []), ...manualWindows(index, quota.connector, now)];
  for (const window of quota.windows) {
    if (window.source === "estimated" && !window.id.startsWith("observed:")) window.advisory = true;
  }
  const windows = [...quota.windows, ...added];
  const manualSchedule = manualReadings(index, quota.connector, now).flatMap((record) => record.resetAt === undefined ? [] : [{
    id: `manual-reset:${record.id}`, pool: record.poolId, label: `${record.label} (manual)`, confidence: "account-specific" as const,
    ...computeReset({ kind: "provider", resetAt: record.resetAt, observedAt: record.at }, { now }), evidence: [],
    note: `Reset entered ${new Date(record.at).toISOString()}; not provider-confirmed.`,
  }]);
  return {
    ...quota, windows, learning, schedule: [...scheduleFor(quota.connector, now, { reportedWindowIds: reported }), ...manualSchedule],
    status: quota.status === "unavailable" && added.length ? "available" : quota.status,
    checkedAt: quota.checkedAt ?? (added.length ? now : undefined),
  };
}
