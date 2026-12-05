import type { ConnectorQuota, QuotaWindow, Run, SmartConnector, UsageBudget, WorkflowRun } from "../shared/contracts.js";
import { usageProvider } from "../shared/provider-usage.js";
import { CLI_PROVIDER_IDS } from "../shared/contracts.js";

export type UsageRun = Pick<Run, "id" | "providerId" | "model" | "modelOverride" | "status" | "startedAt" | "finishedAt" | "usage" | "events">;
export type UsageWorkflow = {
  id: string;
  definition: { steps: Array<{ id: string; kind: string; providerId?: string; model?: string }> };
  steps: WorkflowRun["steps"];
};

export function parseUsageBudgets(value: unknown): UsageBudget[] {
  if (!Array.isArray(value)) return [];
  const keys = new Set<string>();
  return value.slice(0, 200).map((raw) => {
    if (!raw || typeof raw !== "object") throw new Error("Invalid usage budget.");
    const row = raw as UsageBudget;
    const model = row.model ?? "";
    if (![...CLI_PROVIDER_IDS, "freebuff"].includes(row.connector) ||
        typeof model !== "string" || model.length > 200 || /[\u0000-\u001f]/.test(model) ||
        (row.provider !== undefined && (typeof row.provider !== "string" || !/^[a-z0-9_-]{1,100}$/i.test(row.provider))) ||
        !["requests", "tokens", "credits", "usd", "hours"].includes(row.unit) || !["day", "month", "manual"].includes(row.period) ||
        (row.unit === "credits" && (!Number.isFinite(row.tokensPerCredit) || row.tokensPerCredit! <= 0)) ||
        !["local", "utc"].includes(row.timezone) || !Number.isFinite(row.limit) || row.limit <= 0 ||
        !Number.isFinite(row.used) || row.used < 0 || !Number.isFinite(row.since) || row.since < 0 ||
        (row.resetsAt !== undefined && (!Number.isFinite(row.resetsAt) || row.resetsAt <= row.since))) {
      throw new Error("Usage budgets need a valid connector, model, positive allowance, unit, reset period and tracking date.");
    }
    const key = `${row.connector}:${row.provider ?? ""}:${model.trim()}`;
    if (keys.has(key)) throw new Error("Only one usage budget is allowed per provider scope.");
    keys.add(key);
    return { connector: row.connector, provider: row.provider, model: model.trim(), limit: row.limit, unit: row.unit,
      period: row.period, timezone: row.timezone, used: row.used, since: row.since, resetsAt: row.resetsAt, tokensPerCredit: row.tokensPerCredit };
  });
}

function interval(budget: UsageBudget, now: number) {
  if (budget.period === "manual") return { start: budget.since, reset: budget.resetsAt };
  const date = new Date(now);
  if (budget.timezone === "utc") {
    date.setUTCHours(0, 0, 0, 0);
    if (budget.period === "month") date.setUTCDate(1);
  } else {
    date.setHours(0, 0, 0, 0);
    if (budget.period === "month") date.setDate(1);
  }
  const start = date.getTime();
  if (budget.timezone === "utc") {
    if (budget.period === "month") date.setUTCMonth(date.getUTCMonth() + 1);
    else date.setUTCDate(date.getUTCDate() + 1);
  } else if (budget.period === "month") date.setMonth(date.getMonth() + 1);
  else date.setDate(date.getDate() + 1);
  return { start, reset: date.getTime() };
}

export function estimatedQuota(connector: SmartConnector, reported: ConnectorQuota, budgets: readonly UsageBudget[],
  runs: readonly UsageRun[], workflows: readonly UsageWorkflow[], now = Date.now()): ConnectorQuota {
  const windows: QuotaWindow[] = budgets.filter((budget) => budget.connector === connector).flatMap((budget, index): QuotaWindow[] => {
    const { start, reset } = interval(budget, now);
    // A manual period with a known reset stops applying after that reset; never invent a new allowance.
    if (reset !== undefined && reset <= now) return [];
    const since = Math.max(start, budget.since);
    let used = budget.since >= start ? budget.used : 0;
    let incomplete = false;
    for (const run of runs) {
      const model = run.model ?? run.modelOverride ?? "";
      if (run.providerId !== connector || (budget.provider && usageProvider(connector, model) !== budget.provider) || (budget.model && model !== budget.model)) continue;
      const at = Date.parse(run.startedAt);
      const end = Math.min(now, Date.parse(run.finishedAt ?? "") || now);
      if (budget.unit === "hours") used += Math.max(0, end - Math.max(at, since)) / 3_600_000;
      else if (at >= since) {
        if (budget.unit === "requests") used++;
        if (budget.unit === "tokens") used += (run.usage.inputTokens ?? 0) + (run.usage.outputTokens ?? 0);
        if (budget.unit === "credits") used += ((run.usage.inputTokens ?? 0) + (run.usage.outputTokens ?? 0)) / (budget.tokensPerCredit ?? 1);
        if (budget.unit === "usd") used += run.usage.costUsd ?? 0;
        if ((budget.unit === "tokens" || budget.unit === "credits") && (run.usage.inputTokens === undefined || run.usage.outputTokens === undefined)) incomplete = true;
        if (budget.unit === "usd" && run.usage.costUsd === undefined) incomplete = true;
      }
    }
    if (connector === "freebuff" && budget.unit === "hours") for (const workflow of workflows) {
      for (const step of workflow.steps) {
        const definition = workflow.definition.steps.find((entry) => entry.id === step.stepId);
        if (definition?.kind !== "agent" || definition.providerId !== "freebuff" || !step.startedAt ||
            (budget.model && definition.model !== budget.model) || step.status === "skipped") continue;
        for (const interval of step.activeIntervals ?? []) {
          used += Math.max(0, Math.min(now, interval.end ?? (step.finishedAt ? Date.parse(step.finishedAt) : now)) - Math.max(since, interval.start)) / 3_600_000;
        }
      }
    }
    const remaining = Math.max(0, budget.limit - used);
    const common = { source: "estimated" as const, incomplete, soft: connector === "github-copilot", resetsAt: reset, provider: budget.provider,
      ...(budget.model ? { models: [budget.model] } : {}) };
    const label = `${budget.model || budget.provider || connector} · shared ${budget.period === "manual" ? "allowance" : budget.period === "day" ? "daily budget" : "monthly budget"}`;
    return [
      { ...common, id: `local-budget:${index}`, label, remaining: remaining / budget.limit * 100, unit: "percent" as const },
      { ...common, id: `local-balance:${index}`, label, remaining, unit: budget.unit },
    ];
  });
  const observations: NonNullable<ConnectorQuota["observations"]> = [];
  // Keep an observed OpenCode free-model exhaustion until a configured reset or manual acknowledgement.
  if (connector === "opencode") for (const run of runs) {
    const model = run.model ?? run.modelOverride ?? "";
    if (run.providerId !== connector || run.status !== "failed" || !run.events.some((event) =>
        event.type === "error" && /free usage limit reached/i.test(event.text))) continue;
    const at = Date.parse(run.finishedAt ?? run.startedAt);
    const budget = budgets.find((entry) => entry.connector === connector && (entry.model === model ||
      (!entry.model && (!entry.provider || entry.provider === usageProvider(connector, model)))));
    const laterSuccess = runs.filter((entry) => entry.providerId === connector && (entry.model ?? entry.modelOverride) === model &&
      entry.status === "completed" && Date.parse(entry.startedAt) > at).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))[0];
    observations.push({ model, exhaustedAt: at, resetObservedAt: laterSuccess ? Date.parse(laterSuccess.startedAt) : undefined });
    if (laterSuccess || (budget && (budget.since > at || (budget.period !== "manual" && interval(budget, now).start > at) || (budget.resetsAt !== undefined && budget.resetsAt <= now)))) continue;
    if (!windows.some((window) => window.id === `observed:${model}`)) windows.push({
      id: `observed:${model}`, label: `${model} · daily limit reached; reset ${budget?.resetsAt ? "configured" : "unknown"}`,
      remaining: 0, unit: "percent", models: [model], source: "reported", resetsAt: budget?.resetsAt,
    });
  }
  return { ...reported, observations, status: windows.length ? "available" : reported.status,
    checkedAt: windows.length ? now : reported.checkedAt,
    windows: [...(windows.length && reported.status !== "available" ? [] : reported.windows), ...windows] };
}
