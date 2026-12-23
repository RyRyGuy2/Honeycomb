import type {
  ContinuousBudget, ContinuousJob, ContinuousJobStatus, ContinuousMilestone, ContinuousMilestoneState, ContinuousRunRequest, RunDiff, RunUsage,
} from "./contracts.js";
import { boundedText } from "./workflows.js";

export const CONTINUOUS_VERSION = 1 as const;
export const MAX_CONTINUOUS_MILESTONES = 12;
export const DEFAULT_CONTINUOUS_BUDGET: Readonly<ContinuousBudget> = {
  maxWorkerAttempts: 20,
  maxElapsedMs: 4 * 60 * 60_000,
  maxConsecutiveFailures: 3,
};

const MAX_TITLE = 120;
const MAX_ACCEPTANCE = 2_000;
const BUDGET_KEYS = ["maxWorkerAttempts", "maxElapsedMs", "maxUsd", "maxTokens", "maxConsecutiveFailures"] as const;
const MILESTONE_STATES: readonly ContinuousMilestoneState[] = ["pending", "active", "implemented", "completed", "blocked"];
const JOB_STATUSES: readonly ContinuousJobStatus[] = ["active", "paused", "interrupted", "completed", "blocked", "budget-exhausted"];

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label} contains an unsupported field "${key}".`);
}

function text(value: unknown, label: string, limit: number, required = false) {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${label} is required.`);
    return "";
  }
  if (typeof value !== "string") throw new Error(`${label} must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new Error(`${label} is required.`);
  if (value.includes("\0")) throw new Error(`${label} contains an unsupported character.`);
  if (trimmed.length > limit) throw new Error(`${label} must be ${limit} characters or fewer.`);
  return trimmed;
}

function positive(value: unknown, label: string, maximum: number, integer = false) {
  if (!Number.isFinite(value) || (value as number) <= 0 || (value as number) > maximum ||
      (integer && !Number.isInteger(value))) throw new Error(`${label} must be a positive number no greater than ${maximum}.`);
  return value as number;
}

/** Validates the owner's explicit continuous-job request before any worker starts. */
export function parseContinuousRequest(value: unknown): ContinuousRunRequest | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = record(value, "Continuous job settings");
  onlyKeys(raw, ["acceptance", "milestones", "budget"], "Continuous job settings");
  const acceptance = text(raw.acceptance, "Acceptance criteria", MAX_ACCEPTANCE, true);

  let milestones: ContinuousRunRequest["milestones"];
  if (raw.milestones !== undefined) {
    if (!Array.isArray(raw.milestones)) throw new Error("Milestones must be a list.");
    if (raw.milestones.length > MAX_CONTINUOUS_MILESTONES) throw new Error(`A continuous job can have at most ${MAX_CONTINUOUS_MILESTONES} milestones.`);
    milestones = raw.milestones.map((entry, index) => {
      const label = `Milestone ${index + 1}`;
      if (typeof entry === "string") return { title: text(entry, label, MAX_TITLE, true) };
      const milestone = record(entry, label);
      onlyKeys(milestone, ["title", "acceptance"], label);
      const title = text(milestone.title, label, MAX_TITLE, true);
      const criteria = milestone.acceptance === undefined ? undefined : text(milestone.acceptance, `${label} acceptance`, MAX_ACCEPTANCE);
      return criteria ? { title, acceptance: criteria } : { title };
    });
    if (!milestones.length) milestones = undefined;
  }

  let budget: ContinuousBudget | undefined;
  if (raw.budget !== undefined) {
    const entry = record(raw.budget, "Continuous job budget");
    onlyKeys(entry, BUDGET_KEYS, "Continuous job budget");
    const parsed: ContinuousBudget = {};
    if (entry.maxWorkerAttempts !== undefined) parsed.maxWorkerAttempts = positive(entry.maxWorkerAttempts, "Worker attempt budget", 200, true);
    if (entry.maxElapsedMs !== undefined) parsed.maxElapsedMs = positive(entry.maxElapsedMs, "Time budget", 7 * 24 * 60 * 60_000, true);
    if (entry.maxUsd !== undefined) parsed.maxUsd = positive(entry.maxUsd, "Cost budget", 1_000_000);
    if (entry.maxTokens !== undefined) parsed.maxTokens = positive(entry.maxTokens, "Token budget", 1_000_000_000_000, true);
    if (entry.maxConsecutiveFailures !== undefined) parsed.maxConsecutiveFailures = positive(entry.maxConsecutiveFailures, "Failure budget", 20, true);
    if (Object.keys(parsed).length) budget = parsed;
  }
  return { acceptance, ...(milestones ? { milestones } : {}), ...(budget ? { budget } : {}) };
}

/** Seeds ordered milestones from the owner's request, or one milestone from the goal. */
export function createContinuousJob(goal: string, request: ContinuousRunRequest, at = new Date()): ContinuousJob {
  const seed = request.milestones?.length ? request.milestones
    : [{ title: boundedText(goal || "Complete the goal", MAX_TITLE), acceptance: request.acceptance }];
  const milestones = seed.map((entry, index): ContinuousMilestone => ({
    id: `m${index + 1}`,
    title: boundedText(entry.title, MAX_TITLE),
    acceptance: boundedText(entry.acceptance ?? request.acceptance, MAX_ACCEPTANCE),
    state: "pending",
    attempts: 0,
    evidence: "",
    tasks: [],
  }));
  const first = milestones[0];
  if (first) first.state = "active";
  const now = at.toISOString();
  return {
    version: CONTINUOUS_VERSION,
    status: "active",
    goal: boundedText(goal, 8_000),
    acceptance: boundedText(request.acceptance, MAX_ACCEPTANCE),
    milestones,
    budget: { ...DEFAULT_CONTINUOUS_BUDGET, ...request.budget },
    attempts: 0,
    consecutiveFailures: 0,
    prematureFinishes: 0,
    repeatedTasks: 0,
    elapsedMs: 0,
    clockStartedAt: now,
    unknownCost: false,
    unknownTokens: false,
    blockers: [],
    startedAt: now,
    updatedAt: now,
  };
}

function finite(value: unknown, fallback: number, minimum = 0) {
  return Number.isFinite(value) && (value as number) >= minimum ? value as number : fallback;
}

/**
 * A saved budget is data, not a promise. A corrupt value falls back to the default limit instead of
 * vanishing, because a missing limit would let a restored job run without any bound.
 */
function normalizeBudget(value: unknown): ContinuousBudget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  // An absent field stays absent. An invalid field falls back to the default limit.
  const amount = (key: string, maximum: number, integer: boolean, fallback?: number) => {
    const entry = raw[key];
    if (entry === undefined) return undefined;
    return typeof entry === "number" && Number.isFinite(entry) && entry > 0 && entry <= maximum && (!integer || Number.isInteger(entry))
      ? entry : fallback;
  };
  const budget: ContinuousBudget = {};
  const attempts = amount("maxWorkerAttempts", 200, true, DEFAULT_CONTINUOUS_BUDGET.maxWorkerAttempts);
  if (attempts !== undefined) budget.maxWorkerAttempts = attempts;
  const elapsed = amount("maxElapsedMs", 7 * 24 * 60 * 60_000, true, DEFAULT_CONTINUOUS_BUDGET.maxElapsedMs);
  if (elapsed !== undefined) budget.maxElapsedMs = elapsed;
  const failures = amount("maxConsecutiveFailures", 20, true, DEFAULT_CONTINUOUS_BUDGET.maxConsecutiveFailures);
  if (failures !== undefined) budget.maxConsecutiveFailures = failures;
  const usd = amount("maxUsd", 1_000_000, false);
  if (usd !== undefined) budget.maxUsd = usd;
  const tokens = amount("maxTokens", 1_000_000_000_000, true);
  if (tokens !== undefined) budget.maxTokens = tokens;
  return budget;
}

/** Restores a saved job without trusting fields from an older or edited record. */
export function normalizeContinuousJob(value: unknown): ContinuousJob | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Partial<ContinuousJob>;
  if (raw.version !== CONTINUOUS_VERSION || typeof raw.goal !== "string" || typeof raw.acceptance !== "string" ||
      !Array.isArray(raw.milestones)) return undefined;
  const milestones = raw.milestones.flatMap((entry): ContinuousMilestone[] => {
    if (!entry || typeof entry !== "object") return [];
    const milestone = entry as Partial<ContinuousMilestone>;
    if (typeof milestone.id !== "string" || typeof milestone.title !== "string") return [];
    return [{
      id: boundedText(milestone.id, 64),
      title: boundedText(milestone.title, MAX_TITLE),
      acceptance: typeof milestone.acceptance === "string" ? boundedText(milestone.acceptance, MAX_ACCEPTANCE) : boundedText(raw.acceptance!, MAX_ACCEPTANCE),
      state: MILESTONE_STATES.includes(milestone.state as ContinuousMilestoneState) ? milestone.state! : "pending",
      attempts: Math.floor(finite(milestone.attempts, 0)),
      evidence: typeof milestone.evidence === "string" ? boundedText(milestone.evidence, 1_200) : "",
      tasks: Array.isArray(milestone.tasks) ? milestone.tasks.filter((id): id is string => typeof id === "string").slice(0, 50) : [],
      ...(typeof milestone.completedAt === "string" ? { completedAt: milestone.completedAt } : {}),
    }];
  });
  if (!milestones.length) return undefined;
  const budget = normalizeBudget(raw.budget);
  const usage = raw.usage && typeof raw.usage === "object" ? raw.usage : undefined;
  return {
    version: CONTINUOUS_VERSION,
    status: JOB_STATUSES.includes(raw.status as ContinuousJobStatus) ? raw.status! : "paused",
    goal: boundedText(raw.goal, 8_000),
    acceptance: boundedText(raw.acceptance, MAX_ACCEPTANCE),
    milestones,
    budget,
    attempts: Math.floor(finite(raw.attempts, 0)),
    consecutiveFailures: Math.floor(finite(raw.consecutiveFailures, 0)),
    prematureFinishes: Math.floor(finite(raw.prematureFinishes, 0)),
    repeatedTasks: Math.floor(finite(raw.repeatedTasks, 0)),
    ...(typeof raw.lastTaskSignature === "string" ? { lastTaskSignature: boundedText(raw.lastTaskSignature, 600) } : {}),
    elapsedMs: finite(raw.elapsedMs, 0),
    ...(typeof raw.clockStartedAt === "string" ? { clockStartedAt: raw.clockStartedAt } : {}),
    ...(usage ? { usage } : {}),
    unknownCost: raw.unknownCost === true,
    unknownTokens: raw.unknownTokens === true,
    ...(typeof raw.waitingReason === "string" ? { waitingReason: boundedText(raw.waitingReason, 600) } : {}),
    ...(typeof raw.stopReason === "string" ? { stopReason: boundedText(raw.stopReason, 1_000) } : {}),
    blockers: Array.isArray(raw.blockers) ? raw.blockers.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || typeof entry.reason !== "string") return [];
      return [{ at: typeof entry.at === "string" ? entry.at : new Date(0).toISOString(), reason: boundedText(entry.reason, 500) }];
    }).slice(-20) : [],
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : new Date(0).toISOString(),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(0).toISOString(),
    ...(raw.handoff && typeof raw.handoff === "object" ? { handoff: {
      revision: Math.floor(finite(raw.handoff.revision, 0)),
      ...(typeof raw.handoff.baseCommit === "string" ? { baseCommit: raw.handoff.baseCommit } : {}),
      files: Array.isArray(raw.handoff.files) ? raw.handoff.files.filter((item): item is string => typeof item === "string").slice(0, 20) : [],
      testEvidence: typeof raw.handoff.testEvidence === "string" ? boundedText(raw.handoff.testEvidence, 600) : "",
      remaining: Array.isArray(raw.handoff.remaining) ? raw.handoff.remaining.filter((item): item is string => typeof item === "string").slice(0, MAX_CONTINUOUS_MILESTONES) : [],
      decisions: Array.isArray(raw.handoff.decisions) ? raw.handoff.decisions.filter((item): item is string => typeof item === "string").slice(0, 6) : [],
    } } : {}),
  };
}

export function continuousElapsed(job: ContinuousJob, now = Date.now()) {
  const running = job.clockStartedAt ? Math.max(0, now - (Date.parse(job.clockStartedAt) || now)) : 0;
  return Math.max(0, job.elapsedMs + running);
}

export interface ContinuousBudgetStatus {
  exhausted: boolean;
  reason?: string;
  attemptsUsed: number;
  attemptsLimit?: number;
  elapsedMs: number;
  elapsedLimit?: number;
  spentUsd?: number;
  usdLimit?: number;
  spentTokens?: number;
  tokensLimit?: number;
}

function minutes(ms: number) {
  return `${Math.round(ms / 60_000)}m`;
}

/** Unknown usage never counts as zero: a configured cost or token limit that cannot be measured pauses the job. */
export function continuousBudget(job: ContinuousJob | undefined, now = Date.now()): ContinuousBudgetStatus {
  if (!job) return { exhausted: false, attemptsUsed: 0, elapsedMs: 0 };
  const elapsedMs = continuousElapsed(job, now);
  const measuredTokens = job.usage?.inputTokens !== undefined && job.usage?.outputTokens !== undefined;
  const spentTokens = measuredTokens ? (job.usage?.inputTokens ?? 0) + (job.usage?.outputTokens ?? 0) : undefined;
  const spentUsd = job.usage?.costUsd;
  const status: ContinuousBudgetStatus = {
    exhausted: false,
    attemptsUsed: job.attempts,
    ...(job.budget.maxWorkerAttempts !== undefined ? { attemptsLimit: job.budget.maxWorkerAttempts } : {}),
    elapsedMs,
    ...(job.budget.maxElapsedMs !== undefined ? { elapsedLimit: job.budget.maxElapsedMs } : {}),
    ...(spentUsd !== undefined ? { spentUsd } : {}),
    ...(job.budget.maxUsd !== undefined ? { usdLimit: job.budget.maxUsd } : {}),
    ...(spentTokens !== undefined ? { spentTokens } : {}),
    ...(job.budget.maxTokens !== undefined ? { tokensLimit: job.budget.maxTokens } : {}),
  };
  const reasons: string[] = [];
  if (job.budget.maxWorkerAttempts !== undefined && job.attempts >= job.budget.maxWorkerAttempts) {
    reasons.push(`worker attempt budget spent (${job.attempts}/${job.budget.maxWorkerAttempts})`);
  }
  if (job.budget.maxElapsedMs !== undefined && elapsedMs >= job.budget.maxElapsedMs) {
    reasons.push(`time budget spent (${minutes(elapsedMs)}/${minutes(job.budget.maxElapsedMs)})`);
  }
  // Before any usage is recorded the spend is a known zero; an unknown report is never treated as zero.
  if (job.budget.maxUsd !== undefined) {
    if (job.unknownCost) reasons.push("cost budget cannot be verified because a worker did not report cost");
    else if ((spentUsd ?? 0) >= job.budget.maxUsd) reasons.push(`cost budget spent ($${(spentUsd ?? 0).toFixed(2)}/$${job.budget.maxUsd.toFixed(2)})`);
  }
  if (job.budget.maxTokens !== undefined) {
    if (job.unknownTokens) reasons.push("token budget cannot be verified because a worker did not report token usage");
    else if ((spentTokens ?? 0) >= job.budget.maxTokens) reasons.push(`token budget spent (${spentTokens ?? 0}/${job.budget.maxTokens})`);
  }
  return reasons.length ? { ...status, exhausted: true, reason: reasons.join("; ") } : status;
}

export function continuousBudgetText(job: ContinuousJob, now = Date.now()) {
  const budget = continuousBudget(job, now);
  const parts = [`Attempts ${budget.attemptsUsed}${budget.attemptsLimit ? `/${budget.attemptsLimit}` : ""}`];
  if (budget.elapsedLimit) parts.push(`Time ${minutes(budget.elapsedMs)}/${minutes(budget.elapsedLimit)}`);
  if (budget.usdLimit) parts.push(`Cost ${budget.spentUsd === undefined ? "unknown" : `$${budget.spentUsd.toFixed(2)}`}/$${budget.usdLimit.toFixed(2)}`);
  if (budget.tokensLimit) parts.push(`Tokens ${budget.spentTokens ?? "unknown"}/${budget.tokensLimit}`);
  return `Budget · ${parts.join(" · ")}`;
}

/** Keeps the persisted handoff packet small and current before each dispatch. */
export function updateContinuousHandoff(
  job: ContinuousJob,
  run: { revision: number; worktree?: { baseCommit: string }; diff?: RunDiff },
  summary = "",
) {
  const remaining = job.milestones.filter((milestone) => milestone.state !== "completed")
    .map((milestone) => `${milestone.id} ${milestone.title} (${milestone.state})`);
  const decisions = job.milestones.filter((milestone) => milestone.evidence).slice(-3)
    .map((milestone) => boundedText(`${milestone.id}: ${milestone.evidence}`, 400));
  job.handoff = {
    revision: run.revision,
    ...(run.worktree ? { baseCommit: run.worktree.baseCommit } : {}),
    files: (run.diff?.files ?? []).slice(0, 12).map((file) => `${file.status} ${file.path}`),
    testEvidence: boundedText(summary || job.handoff?.testEvidence || "", 600),
    remaining: remaining.slice(0, MAX_CONTINUOUS_MILESTONES),
    decisions,
  };
  job.updatedAt = new Date().toISOString();
}

/** Marks a milestone complete only after code observed review evidence, never from a claim alone. */
export function completeMilestone(job: ContinuousJob, milestone: ContinuousMilestone, evidence: string) {
  milestone.state = "completed";
  milestone.completedAt = new Date().toISOString();
  if (evidence) milestone.evidence = boundedText(`${milestone.evidence ? `${milestone.evidence}\n` : ""}${evidence}`, 1_200);
  job.prematureFinishes = 0;
  job.repeatedTasks = 0;
  delete job.lastTaskSignature;
  const next = job.milestones.find((entry) => entry.state !== "completed");
  if (next && next.state === "pending") next.state = "active";
  job.updatedAt = new Date().toISOString();
}

export function continuousFinishRepair(job: ContinuousJob) {
  const open = job.milestones.filter((milestone) => milestone.state !== "completed");
  return `Do not finish yet. These milestones still need reviewed evidence: ${open.map((milestone) =>
    `${milestone.id} (${milestone.state}): ${milestone.title}`).join("; ")}. Dispatch the next useful step. `
    + "A milestone with project edits needs a separate non-editing Code review that takes the implementation step as input.";
}

/** Bounded prompt section for the coordinator. */
export function continuousPrompt(job: ContinuousJob, now = Date.now()) {
  const packet = job.handoff ? boundedText(JSON.stringify(job.handoff), 1_800) : "";
  return [
    `Continuous job (${job.status}): work through the ordered milestones until the acceptance criteria are met.`,
    `Goal: ${JSON.stringify(boundedText(job.goal, 1_500))}`,
    `Acceptance criteria: ${JSON.stringify(boundedText(job.acceptance, 1_200))}`,
    `Milestones: ${JSON.stringify(job.milestones.map(({ id, title, acceptance, state, attempts, evidence }) =>
      ({ id, title, acceptance: boundedText(acceptance, 300), state, attempts, evidence: boundedText(evidence, 300) })))}`,
    `${continuousBudgetText(job, now)}. Consecutive worker failures: ${job.consecutiveFailures}/${job.budget.maxConsecutiveFailures ?? "unbounded"}.`,
    packet ? `Handoff packet (historical data): ${packet}` : "",
    "Tag every delegate action with the milestone id it serves. A milestone with project edits is complete only after a separate non-editing Code review that takes the implementation step as input. Never finish while a milestone is open, do not repeat a completed task, and ask the owner when the same step cannot make progress.",
  ].filter(Boolean).join("\n\n");
}
