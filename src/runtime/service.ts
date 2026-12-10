import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { WorktreeManager } from "../service/worktree.js";
import {
  claimRetryAfterMs, inputHash, isEditingAllowed, isModelAllowed, parseRouteId, runUrl, sameProject,
  selectConfiguredRoute, type AssignmentCapability, type RuntimeConfig, type RuntimePlan, type RuntimeRunView as RunView,
  type WaitingReason,
} from "../shared/runtime.js";
import type { RuntimeExecutor } from "./executor.js";
import {
  newId, newToken, RuntimeConflictError, RuntimeStore, tokenHash,
  type AssignmentRecord, type AttemptRecord, type RunRecord, type SubmitResult,
} from "./store.js";

/**
 * One application service serves both the desktop and MCP adapters. It owns job acceptance,
 * planning, scheduling, leases, cancellation and recovery; adapters only translate transport.
 */

const MAX_PROMPT = 20_000;
const MAX_GOAL = 2_000;
const MAX_RESULT = 100_000;
const MAX_SUMMARY = 2_000;
const MAX_ARTIFACTS = 50;
const TERMINAL: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "interrupted"]);

export interface RuntimeNotification {
  type: "attention" | "completed" | "failed" | "reassigned";
  runId: string;
  title: string;
  body: string;
}

export interface RunAccess {
  ownerId: string;
  /** Set for a scoped external-worker credential. It cannot read unrelated runs. */
  workerId?: string;
}

export interface StartRunInput {
  ownerId: string;
  projectId: string;
  goal: string;
  prompt: string;
  requestId: string;
  /** A route the caller prefers as coordinator. Saved policy can refuse it. */
  coordinator?: string;
}

export interface ClaimView {
  claim: {
    runId: string;
    assignmentId: string;
    attemptId: string;
    generation: number;
    leaseToken: string;
    deadlineAt: string;
    workerId: string;
    assignment: { title: string; goal: string; acceptance: string; capabilities: string[]; dependsOn: string[]; connector?: string; model?: string };
    context: { goal: string; projectPath: string; dependencyResults: Array<{ assignmentId: string; title: string; result: string }> };
    worktree?: { id: string; path: string; branch: string; baseCommit: string };
  } | null;
  retryAfterMs: number;
}

export interface RuntimeServiceOptions {
  store: RuntimeStore;
  config: () => RuntimeConfig;
  executor: RuntimeExecutor;
  worktrees: WorktreeManager;
  notify?: (notification: RuntimeNotification) => void;
  log?: (message: string) => void;
}

function terminal(status: string): boolean {
  return TERMINAL.has(status);
}

function bounded(value: unknown, label: string, max: number, required = true): string {
  if (typeof value !== "string") {
    if (!required && value === undefined) return "";
    throw new Error(`${label} must be text.`);
  }
  const text = value.replace(/\0/g, "").trim();
  if (required && !text) throw new Error(`${label} must not be empty.`);
  if (text.length > max) throw new Error(`${label} must be at most ${max} characters.`);
  return text;
}

function artifacts(value: unknown): Array<{ kind: string; path?: string; sha256?: string; bytes?: number }> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ARTIFACTS) throw new Error(`Artifacts must be a list of at most ${MAX_ARTIFACTS}.`);
  return value.map((raw) => {
    if (!raw || typeof raw !== "object") throw new Error("Each artifact must be an object.");
    const entry = raw as Record<string, unknown>;
    return {
      kind: bounded(entry.kind, "Artifact kind", 40),
      ...(typeof entry.path === "string" && entry.path ? { path: bounded(entry.path, "Artifact path", 2_000) } : {}),
      ...(typeof entry.sha256 === "string" ? { sha256: bounded(entry.sha256, "Artifact hash", 64) } : {}),
      ...(typeof entry.bytes === "number" && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 ? { bytes: entry.bytes } : {}),
    };
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export function createRuntimeService(options: RuntimeServiceOptions) {
  const { store, executor, worktrees } = options;
  const advancing = new Set<string>();
  const advanceAgain = new Set<string>();
  const dispatching = new Set<string>();
  const controllers = new Map<string, AbortController>();
  const nativeTasks = new Map<string, { runId: string; edit: boolean }>();
  const timers = new Set<NodeJS.Timeout>();

  const log = options.log ?? ((message: string) => console.error(message));
  const config = () => options.config();

  function notify(notification: RuntimeNotification): void {
    try { options.notify?.(notification); } catch (error) { log(`Could not notify: ${error instanceof Error ? error.message : String(error)}`); }
  }

  function schedule(runId: string, ms: number): void {
    const timer = setTimeout(() => {
      timers.delete(timer);
      void advance(runId);
    }, ms);
    timer.unref();
    timers.add(timer);
  }

  function accessible(access: RunAccess, run: RunRecord | undefined): RunRecord | undefined {
    if (!run) return undefined;
    if (run.ownerId !== access.ownerId) return undefined;
    if (access.workerId && !store.workerOwnsRun(access.workerId, run.id)) return undefined;
    return run;
  }

  function view(run: RunRecord, withEvents = true, after = 0, limit = 100): RunView {
    const assignments = store.assignments(run.id);
    const plan = store.latestPlan(run.id);
    const events = withEvents ? store.events(run.id, after, limit) : [];
    return {
      runId: run.id,
      status: run.status,
      runUrl: runUrl(run.id),
      projectId: run.projectId,
      projectPath: run.projectPath,
      goal: run.goal,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      ...(run.reason ? { reason: run.reason } : {}),
      ...(run.error ? { error: run.error } : {}),
      ...(run.waitingReason ? { waitingReason: run.waitingReason } : {}),
      ...(run.summary ? { summary: run.summary } : {}),
      ...(run.result ? { result: run.result } : {}),
      ...(run.resultJson ? { resultJson: run.resultJson } : {}),
      ...(run.coordinator ? { coordinator: run.coordinator } : {}),
      ...(run.routeId ? { routeId: run.routeId } : {}),
      cancelRequested: run.cancelRequested,
      assignments: assignments.map((assignment) => {
        const attempts = store.attemptsForAssignment(assignment.id);
        const accepted = attempts.filter((attempt) => attempt.status === "accepted").at(-1);
        return {
          id: assignment.id,
          title: assignment.title,
          status: assignment.status,
          capabilities: assignment.capabilities,
          dependsOn: assignment.dependsOn,
          ...(assignment.connector ? { connector: assignment.connector } : {}),
          ...(assignment.model ? { model: assignment.model } : {}),
          ...(accepted?.result ? { result: accepted.result } : {}),
          attempts: attempts.map((attempt) => ({
            id: attempt.id,
            generation: attempt.generation,
            status: attempt.status,
            workerKind: attempt.workerKind,
            workerId: attempt.workerId,
            deadlineAt: attempt.deadlineAt,
            ...(attempt.submittedAt ? { submittedAt: attempt.submittedAt } : {}),
            ...(attempt.outcome ? { outcome: attempt.outcome } : {}),
            ...(attempt.worktreeId && attempt.worktreePath ? {
              worktree: { id: attempt.worktreeId, path: attempt.worktreePath, baseCommit: attempt.baseCommit ?? "" },
            } : {}),
            ...(attempt.result ? { result: attempt.result } : {}),
          })),
        };
      }),
      artifacts: store.artifacts(run.id).map((artifact) => ({
        id: artifact.id, kind: artifact.kind,
        ...(artifact.attemptId ? { attemptId: artifact.attemptId } : {}),
        ...(artifact.path ? { path: artifact.path } : {}),
        ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
        ...(artifact.bytes !== undefined ? { bytes: artifact.bytes } : {}),
      })),
      ...(plan ? { plan: { revision: plan.revision, summary: plan.plan.summary } } : {}),
      events: events.map((event) => ({ sequence: event.sequence, type: event.type, at: event.at, data: event.data })),
      nextEventCursor: events.at(-1)?.sequence ?? after,
    };
  }

  function resolveWorkerRoute(cfg: RuntimeConfig, connector?: string, model?: string): { connector: string; model: string } | undefined {
    if (connector && model) {
      return isModelAllowed(cfg, connector, model) ? { connector, model } : undefined;
    }
    for (const route of cfg.workerRoutes) {
      const parsed = parseRouteId(route);
      if (!parsed || !isModelAllowed(cfg, parsed.connector, parsed.model)) continue;
      if (connector && parsed.connector !== connector) continue;
      return parsed;
    }
    if (connector) {
      const models = cfg.connectors.find((entry) => entry.connector === connector)?.models ?? [];
      return models[0] ? { connector, model: models[0] } : undefined;
    }
    return undefined;
  }

  function routeAllowed(cfg: RuntimeConfig, route: string, editing: boolean): boolean {
    const parsed = parseRouteId(route);
    return Boolean(parsed && isModelAllowed(cfg, parsed.connector, parsed.model) && (!editing || isEditingAllowed(cfg, parsed.connector)));
  }

  function nextRouteFor(cfg: RuntimeConfig, assignment: AssignmentRecord): { connector: string; model: string } | undefined {
    const current = assignment.connector && assignment.model ? `${assignment.connector}/${assignment.model}` : "";
    const index = cfg.workerRoutes.indexOf(current);
    const editing = assignment.capabilities.includes("edit");
    for (const route of cfg.workerRoutes.slice(index + 1)) {
      if (!routeAllowed(cfg, route, editing)) continue;
      const parsed = parseRouteId(route);
      if (parsed) return parsed;
    }
    return undefined;
  }

  function budgetBlocks(cfg: RuntimeConfig, connector: string, model: string): { blocked: boolean; resetsAt?: number } {
    for (const budget of cfg.budgets) {
      if (budget.connector !== connector || (budget.model !== model && budget.model !== "*")) continue;
      if (budget.resetsAt && budget.resetsAt <= Date.now()) continue;
      if (budget.used >= budget.limit) return { blocked: true, ...(budget.resetsAt ? { resetsAt: budget.resetsAt } : {}) };
      if (budget.unit === "requests") {
        const used = budget.used + store.attemptsSince(connector, model, budget.since);
        if (used >= budget.limit) return { blocked: true, ...(budget.resetsAt ? { resetsAt: budget.resetsAt } : {}) };
      }
    }
    return { blocked: false };
  }

  function nativeBusy(runId: string): boolean {
    return [...nativeTasks.values()].some((task) => task.runId === runId);
  }

  function hasCapacity(editing: boolean): boolean {
    if (nativeTasks.size >= config().maxConcurrentAssignments) return false;
    if (!editing && [...nativeTasks.values()].some((task) => !task.edit)) return false;
    return true;
  }

  async function setWaiting(run: RunRecord, reason: WaitingReason, text: string): Promise<void> {
    const current = store.run(run.id);
    if (!current || current.status === "waiting" && current.waitingReason === reason && current.reason === text) return;
    store.updateRun(run.id, { status: "waiting", waitingReason: reason, reason: text });
    store.insertEvent(run.id, "waiting", { reason, text });
    log(`Run ${run.id} waits: ${reason}. ${text}`);
    notify({ type: "attention", runId: run.id, title: "Honeycomb needs attention", body: text });
  }

  async function complete(run: RunRecord): Promise<void> {
    const assignments = store.assignments(run.id);
    const results = assignments.map((assignment) => {
      const accepted = store.attemptsForAssignment(assignment.id).filter((attempt) => attempt.status === "accepted").at(-1);
      return { assignmentId: assignment.id, title: assignment.title, result: accepted?.result ?? "", attemptId: accepted?.id };
    });
    const text = results.map((result) => `${result.title}: ${result.result}`).join("\n\n").slice(0, MAX_RESULT);
    store.updateRun(run.id, {
      status: "completed",
      summary: `Completed ${assignments.length} ${assignments.length === 1 ? "assignment" : "assignments"}.`,
      result: text || "The run completed without a written result.",
      resultJson: { assignments: results },
      finishedAt: new Date().toISOString(),
    });
    store.insertEvent(run.id, "completed", { text: "All assignments were accepted.", result: text.slice(0, 4_000) });
    notify({ type: "completed", runId: run.id, title: "Honeycomb run completed", body: `Run ${run.id} finished. Open it to review the result.` });
  }

  async function planRun(run: RunRecord): Promise<void> {
    const cfg = config();
    store.updateRun(run.id, { status: "planning" });
    store.insertEvent(run.id, "planning", { text: "Planning the run." });
    let plan: RuntimePlan;
    const coordinator = selectConfiguredRoute(cfg, cfg.coordinatorRoutes, run.routeId);
    if (coordinator) {
      store.updateRun(run.id, { coordinator: coordinator.connector, coordinatorModel: coordinator.model });
      try {
        plan = await executor.plan({ goal: run.goal, projectPath: run.projectPath, config: cfg });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        store.updateRun(run.id, { status: "failed", error: message,
          reason: `Planning failed: ${message}`.slice(0, 500), finishedAt: new Date().toISOString() });
        store.insertEvent(run.id, "failed", { text: `Planning failed: ${message}` });
        notify({ type: "failed", runId: run.id, title: "Honeycomb planning failed", body: message });
        return;
      }
    } else {
      const route = resolveWorkerRoute(cfg);
      if (!route) {
        store.updateRun(run.id, { status: "failed", reason: "No permitted route is configured.", error: "No permitted route is configured.",
          finishedAt: new Date().toISOString() });
        store.insertEvent(run.id, "failed", { text: "No permitted connector and model route is configured in Honeycomb." });
        notify({ type: "failed", runId: run.id, title: "Honeycomb has no route", body: "Configure an allowed connector and model in Honeycomb." });
        return;
      }
      plan = {
        summary: "One read-only assignment with the saved worker route.",
        assignments: [{ title: "Complete the requested work", goal: run.goal, acceptance: "The result answers the goal.",
          dependsOn: [], capabilities: ["read"] }],
      };
    }
    if (plan.assignments.length > cfg.maxAssignmentsPerRun) {
      store.updateRun(run.id, { status: "failed", reason: "The plan exceeds the saved assignment limit.",
        error: `The plan has ${plan.assignments.length} assignments; the limit is ${cfg.maxAssignmentsPerRun}.`,
        finishedAt: new Date().toISOString() });
      store.insertEvent(run.id, "failed", { text: "The coordinator plan was refused because it exceeds the saved assignment limit." });
      notify({ type: "failed", runId: run.id, title: "Honeycomb refused the plan", body: "The plan exceeds the saved assignment limit." });
      return;
    }
    for (const assignment of plan.assignments) {
      const route = resolveWorkerRoute(cfg, assignment.connector, assignment.model);
      if (!route) {
        const message = `The plan chose a connector or model that the saved policy does not permit: ${assignment.connector ?? "saved route"}${assignment.model ? `/${assignment.model}` : ""}.`;
        store.updateRun(run.id, { status: "failed", reason: "The plan used a route outside policy.", error: message,
          finishedAt: new Date().toISOString() });
        store.insertEvent(run.id, "failed", { text: message });
        notify({ type: "failed", runId: run.id, title: "Honeycomb refused the plan", body: message });
        return;
      }
      if (assignment.capabilities.includes("edit") && !isEditingAllowed(cfg, route.connector)) {
        const message = `The plan asked ${route.connector} to edit, but that connector has no worktree edit access in the saved policy.`;
        store.updateRun(run.id, { status: "failed", reason: "The plan used an editing route outside policy.", error: message,
          finishedAt: new Date().toISOString() });
        store.insertEvent(run.id, "failed", { text: message });
        notify({ type: "failed", runId: run.id, title: "Honeycomb refused the plan", body: message });
        return;
      }
    }
    store.storePlan(run.id, 1, plan, (connector, model) => resolveWorkerRoute(cfg, connector, model));
    store.updateRun(run.id, { status: "running", startedAt: run.startedAt ?? new Date().toISOString(), summary: plan.summary });
    store.insertEvent(run.id, "planned", { text: plan.summary, assignments: plan.assignments.length });
  }

  async function dispatchNative(run: RunRecord, assignment: AssignmentRecord, route: { connector: string; model: string }): Promise<void> {
    const cfg = config();
    const editing = assignment.capabilities.includes("edit");
    if (!routeAllowed(cfg, `${route.connector}/${route.model}`, editing)) {
      await setWaiting(run, "authorization", "The saved policy no longer permits this assignment route.");
      return;
    }
    const budget = budgetBlocks(cfg, route.connector, route.model);
    if (budget.blocked) {
      await setWaiting(run, budget.resetsAt ? "quota reset" : "worker availability",
        `The saved ${route.connector}/${route.model} budget is used up.`);
      return;
    }
    if (!hasCapacity(editing)) return;
    dispatching.add(assignment.id);
    let claim;
    try {
      claim = store.claimNative(assignment.id, `native-${run.ownerId}`, Math.max(cfg.leaseMs * 4, 5 * 60_000));
    } catch (error) {
      dispatching.delete(assignment.id);
      log(`Could not lease ${assignment.id} for native work: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const controller = new AbortController();
    controllers.set(claim.attempt.id, controller);
    nativeTasks.set(claim.attempt.id, { runId: run.id, edit: editing });
    let worktree: { id: string; path: string; baseCommit: string } | undefined;
    if (editing) {
      try {
        const created = await worktrees.create(run.projectPath);
        worktree = { id: created.id, path: created.path, baseCommit: created.baseCommit };
        store.setAttemptWorktree(claim.attempt.id, worktree);
        store.insertEvent(run.id, "worktree", { attemptId: claim.attempt.id, worktreeId: created.id,
          text: `Created ${created.branch} for this attempt at ${created.path}.` });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        store.submit({ attemptId: claim.attempt.id, leaseToken: claim.leaseToken, generation: claim.attempt.generation,
          outcome: "failed", summary: message, usage: { source: "native" } });
        controllers.delete(claim.attempt.id);
        nativeTasks.delete(claim.attempt.id);
        dispatching.delete(assignment.id);
        void advance(run.id);
        return;
      }
    }
    store.insertEvent(run.id, "assigned", {
      attemptId: claim.attempt.id, assignmentId: assignment.id, workerKind: "native", generation: claim.attempt.generation,
      connector: route.connector, model: route.model, text: `Assigned “${assignment.title}” to ${route.connector}/${route.model}.`,
    });
    const dependencies = claim.dependencyResults.map((entry) => `Earlier result “${entry.title}”:\n${entry.result}`).join("\n\n");
    const prompt = [
      `Assignment: ${assignment.title}`,
      `Goal: ${assignment.goal}`,
      `Acceptance: ${assignment.acceptance}`,
      `Project: ${run.projectPath}`,
      ...(dependencies ? [`Context from accepted earlier assignments:\n${dependencies}`] : []),
      "Do the assignment. Finish with a short summary of what you did and any evidence the acceptance criteria are met.",
    ].join("\n\n").slice(0, MAX_PROMPT);
    dispatching.delete(assignment.id);
    void executor.run({ run, assignment, connector: route.connector, model: route.model, prompt,
      projectPath: run.projectPath, ...(worktree ? { worktree } : {}), signal: controller.signal })
      .then((result) => {
        controllers.delete(claim.attempt.id);
        nativeTasks.delete(claim.attempt.id);
        const attempt = store.attempt(claim.attempt.id);
        if (!attempt || attempt.status !== "leased" || controller.signal.aborted) return;
        const usage = { ...result.usage, model: route.model, source: "native" };
        const submitted = store.submit({
          attemptId: claim.attempt.id, leaseToken: claim.leaseToken, generation: claim.attempt.generation,
          outcome: result.status === "completed" ? "completed" : "failed",
          summary: result.status === "completed" ? `“${assignment.title}” completed by ${route.connector}.` : `“${assignment.title}” failed.`,
          result: result.text.slice(0, MAX_RESULT),
          evidence: result.status === "completed" ? "Native connector output." : "Native connector failure output.",
          usage,
          artifacts: [
            ...(worktree ? [{ kind: "worktree", path: worktree.path }] : []),
            { kind: "result", ...(result.text ? { sha256: createHash("sha256").update(result.text).digest("hex") } : {}) },
          ],
        });
        if (submitted.status === "failed") {
          notify({ type: "reassigned", runId: run.id, title: "Honeycomb is replacing a worker",
            body: `“${assignment.title}” failed. Honeycomb will try another attempt if policy allows.` });
        }
        void advance(run.id);
      }, (error: unknown) => {
        controllers.delete(claim.attempt.id);
        nativeTasks.delete(claim.attempt.id);
        const message = error instanceof Error ? error.message : String(error);
        log(`Native assignment ${assignment.id} failed to start: ${message}`);
        const attempt = store.attempt(claim.attempt.id);
        if (attempt?.status === "leased") {
          store.submit({ attemptId: claim.attempt.id, leaseToken: claim.leaseToken, generation: claim.attempt.generation,
            outcome: "failed", summary: message, usage: { source: "native" } });
        }
        void advance(run.id);
      })
      .finally(() => {
        controllers.delete(claim.attempt.id);
        nativeTasks.delete(claim.attempt.id);
      });
  }

  async function advanceOnce(runId: string): Promise<void> {
    let run = store.run(runId);
    if (!run || terminal(run.status) || run.status === "cancelling") return;
    if (run.status === "queued") {
      await planRun(run);
      run = store.run(runId);
      if (!run || run.status !== "running") return;
    }
    if (run.status === "waiting") {
      store.updateRun(run.id, { status: "running" });
      store.insertEvent(run.id, "resumed", { text: "Trying the run again." });
    }
    if (run.status !== "running") return;
    let assignments = store.assignments(runId);
    if (!assignments.length) return;
    const cfg = config();
    for (const assignment of assignments.filter((entry) => entry.status === "failed" || entry.status === "expired")) {
      const failedAttempts = store.attemptsForAssignment(assignment.id)
        .filter((attempt) => attempt.status === "failed" || attempt.status === "expired");
      if (failedAttempts.length >= cfg.maxAttemptsPerAssignment) {
        await setWaiting(store.run(runId) ?? run, "worker availability",
          `“${assignment.title}” used its ${cfg.maxAttemptsPerAssignment} allowed attempts. Review the saved failure and start or resume the work.`);
        return;
      }
      const next = nextRouteFor(cfg, assignment);
      if (next) store.setAssignmentRoute(assignment.id, next.connector, next.model);
      store.reassign(assignment.id, `Replacing attempt ${failedAttempts.length} for “${assignment.title}”.`);
      store.updateRun(runId, { status: "running", reason: undefined });
      notify({ type: "reassigned", runId, title: "Honeycomb replaced a worker",
        body: `“${assignment.title}” will use ${next ? `${next.connector}/${next.model}` : "another attempt"}. Earlier work is kept.` });
      assignments = store.assignments(runId);
    }
    if (assignments.length && assignments.every((assignment) => assignment.status === "accepted")) {
      await complete(run);
      return;
    }
    const external = store.presentWorkers(run.ownerId, run.projectId, Math.max(cfg.leaseMs, 30_000));
    for (const assignment of assignments.filter((entry) => entry.status === "ready")) {
      if (store.run(runId)?.cancelRequested) return;
      if (dispatching.has(assignment.id)) continue;
      const age = Date.now() - Date.parse(assignment.updatedAt);
      if (external.length && age < cfg.externalClaimWindowMs) {
        schedule(runId, Math.min(250, cfg.externalClaimWindowMs - age));
        continue;
      }
      if (!assignment.connector || !assignment.model) {
        await setWaiting(run, "worker availability", "An assignment has no permitted route.");
        return;
      }
      const blocked = budgetBlocks(cfg, assignment.connector, assignment.model);
      if (blocked.blocked) {
        // Do not park a run while its current native attempt is still writing; the completion
        // handler advances the run again and reports waiting then if the budget is still spent.
        if (nativeBusy(runId)) return;
        await setWaiting(run, blocked.resetsAt ? "quota reset" : "worker availability",
          `The ${assignment.connector}/${assignment.model} budget is used up.`);
        return;
      }
      if (!hasCapacity(assignment.capabilities.includes("edit"))) return;
      await dispatchNative(run, assignment, { connector: assignment.connector, model: assignment.model });
    }
  }

  async function advance(runId: string): Promise<void> {
    if (advancing.has(runId)) {
      advanceAgain.add(runId);
      return;
    }
    advancing.add(runId);
    try {
      await advanceOnce(runId);
    } catch (error) {
      log(`Run ${runId} could not advance: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      advancing.delete(runId);
      if (advanceAgain.delete(runId)) void advance(runId);
    }
  }

  const service = {
    store,

    projectIdFor(ownerId: string, path: string): string {
      return `project-${createHash("sha256").update(`${ownerId}\u0000${path.replace(/\\/g, "/").toLowerCase()}`).digest("hex").slice(0, 24)}`;
    },

    resume(): void {
      for (const run of (store.database.prepare("SELECT id FROM runs WHERE status IN ('queued', 'waiting')").all())) {
        void advance(String((run as Record<string, unknown>).id));
      }
    },

    /** A config reload can unblock a run that waited for a route or a budget. */
    configChanged(): void {
      for (const run of (store.database.prepare("SELECT id FROM runs WHERE status = 'waiting'").all())) {
        void advance(String((run as Record<string, unknown>).id));
      }
    },

    async scopeProject(ownerId: string, projectPath: string): Promise<{ projectId: string; path: string }> {
      if (typeof projectPath !== "string" || !projectPath || projectPath.length > 2_000) throw new Error("The project path must be text.");
      if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(projectPath)) throw new Error("The project path must be absolute.");
      let candidate: string;
      try { candidate = await realpath(resolve(projectPath)); } catch { throw new Error("The project folder does not exist or cannot be read."); }
      const cfg = config();
      let allowed = false;
      for (const root of cfg.allowedProjects) {
        try {
          const real = await realpath(resolve(root));
          if (sameProject(real, candidate)) { allowed = true; break; }
        } catch { /* A missing root allows nothing. */ }
      }
      if (!allowed) throw new Error("The project folder is not in Honeycomb's allowed project list.");
      return { projectId: service.projectIdFor(ownerId, candidate), path: candidate };
    },

    async startRun(input: StartRunInput): Promise<{ run: RunRecord; created: boolean }> {
      const cfg = config();
      const goal = bounded(input.goal ?? input.prompt, "Goal", MAX_GOAL);
      const prompt = bounded(input.prompt, "Prompt", MAX_PROMPT);
      const requestId = bounded(input.requestId, "Request ID", 120);
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/.test(requestId)) throw new Error("The request ID must be 1 to 120 safe characters.");
      let projectPath: string | undefined;
      for (const root of cfg.allowedProjects) {
        try {
          const real = await realpath(resolve(root));
          if (service.projectIdFor(input.ownerId, real) === input.projectId) { projectPath = real; break; }
        } catch { /* A missing allowed root matches nothing. */ }
      }
      if (!projectPath) throw new Error("The project is not in Honeycomb's allowed project list. Call scope_project first.");
      let coordinator: string | undefined;
      if (input.coordinator) {
        const permitted = cfg.coordinatorRoutes.includes(input.coordinator) || (!cfg.coordinatorRoutes.length && routeAllowed(cfg, input.coordinator, false));
        if (!permitted) throw new Error("The requested coordinator is not permitted by the saved routing policy.");
        coordinator = input.coordinator;
      }
      const hash = inputHash({ project: projectPath.toLowerCase(), goal, prompt, coordinator: coordinator ?? "" });
      const run = store.createRun({
        id: newId("run"), ownerId: input.ownerId, projectId: input.projectId, projectPath,
        goal, prompt, requestId, inputHash: hash, configRevision: cfg.revision,
        ...(coordinator ? { routeId: coordinator } : {}),
      });
      if (run.created) {
        store.insertEvent(run.run.id, "dispatch-scheduled", { text: "Planning starts in the background." });
        setImmediate(() => void advance(run.run.id));
      }
      return run;
    },

    async get(access: RunAccess, query: { runId?: string; latest?: boolean; projectId?: string; eventsAfter?: number; eventLimit?: number }):
      Promise<RunView | undefined> {
      const after = Number.isSafeInteger(query.eventsAfter) && (query.eventsAfter ?? 0) >= 0 ? query.eventsAfter! : 0;
      const limit = Math.min(Math.max(query.eventLimit ?? 100, 1), 200);
      const run = query.runId
        ? accessible(access, store.runForOwner(access.ownerId, query.runId))
        : accessible(access, access.workerId ? store.latestWorkerRun(access.workerId) : store.latestRun(access.ownerId, query.projectId));
      return run ? view(run, true, after, limit) : undefined;
    },

    async latest(ownerId: string, projectId?: string): Promise<RunView | undefined> {
      const run = store.latestRun(ownerId, projectId);
      return run ? view(run) : undefined;
    },

    async list(ownerId: string, limit = 20): Promise<RunView[]> {
      return store.listRuns(ownerId, Math.min(Math.max(limit, 1), 50)).map((run) => view(run, false));
    },

    async routes(ownerId: string): Promise<Array<{ id: string; connector: string; model: string; kind: string;
      billing: string; status: string; role: string }>> {
      const cfg = config();
      const coordinatorRoutes = new Set(cfg.coordinatorRoutes);
      return cfg.connectors.flatMap((connector) => connector.models.map((model) => {
        const id = `${connector.connector}/${model}`;
        return {
          id, connector: connector.connector, model, kind: "exact",
          billing: connector.billing ?? "unknown", status: "available",
          role: coordinatorRoutes.has(id) ? "coordinator" : "worker",
        };
      }));
    },

    async selectRoute(_ownerId: string, request: { model?: string; needs?: readonly string[] }) {
      const cfg = config();
      if (request.needs?.includes("coordinator")) {
        const route = selectConfiguredRoute(cfg, cfg.coordinatorRoutes);
        if (!route) return undefined;
        return { id: `${route.connector}/${route.model}`, connector: route.connector, model: route.model,
          kind: "exact", billing: cfg.connectors.find((entry) => entry.connector === route.connector)?.billing ?? "unknown",
          status: "available" };
      }
      const chosen = request.model
        ? cfg.connectors.flatMap((connector) => connector.models.map((model) => ({ connector: connector.connector, model })))
            .find((route) => route.model === request.model && isModelAllowed(cfg, route.connector, route.model))
        : selectConfiguredRoute(cfg, cfg.workerRoutes);
      if (!chosen) return undefined;
      return { id: `${chosen.connector}/${chosen.model}`, connector: chosen.connector, model: chosen.model,
        kind: "exact", billing: cfg.connectors.find((entry) => entry.connector === chosen.connector)?.billing ?? "unknown",
        status: "available" };
    },

    async registerWorker(ownerId: string, input: { name?: string; capabilities?: readonly string[]; projectId: string }): Promise<{
      workerId: string; workerToken: string; capabilities: AssignmentCapability[]; projectId: string
    }> {
      const cfg = config();
      const name = bounded(input.name ?? "External worker", "Worker name", 80);
      const projectId = bounded(input.projectId, "Project ID", 128);
      let project: string | undefined;
      for (const root of cfg.allowedProjects) {
        try {
          const real = await realpath(resolve(root));
          if (service.projectIdFor(ownerId, real) === projectId) { project = real; break; }
        } catch { /* A missing allowed root matches nothing. */ }
      }
      if (!project) throw new Error("The project is not in Honeycomb's allowed project list.");
      const requested = input.capabilities ?? ["read"];
      const capabilities: AssignmentCapability[] = [...new Set(requested)].map((capability) => {
        if (capability !== "read" && capability !== "edit") throw new Error("A worker capability must be read or edit.");
        return capability;
      });
      if (!capabilities.length) throw new Error("A worker needs at least one capability.");
      const workerId = newId("worker");
      const workerToken = newToken();
      store.registerWorker({ id: workerId, ownerId, name, kind: "external", capabilities, projectIds: [projectId] });
      store.saveCredential(tokenHash(workerToken), { ownerId, role: "worker", workerId });
      await this.advanceWaiting(ownerId);
      return { workerId, workerToken, capabilities, projectId };
    },

    async advanceWaiting(_ownerId: string): Promise<void> {
      for (const run of store.database.prepare("SELECT id FROM runs WHERE status IN ('running', 'waiting')").all()) {
        await advance(String((run as Record<string, unknown>).id));
      }
    },

    async claim(access: RunAccess, input: { runId?: string; projectId?: string; waitMs?: number; workerId?: string }): Promise<ClaimView> {
      const cfg = config();
      const workerId = access.workerId ?? (input.workerId ? bounded(input.workerId, "Worker ID", 128) : "");
      if (!workerId) throw new Error("Register a worker before claiming work.");
      const worker = store.worker(workerId);
      if (!worker || worker.ownerId !== access.ownerId || worker.revoked) throw new Error("The worker is not registered for this owner.");
      const projectId = input.projectId ?? worker.projectIds[0];
      if (!projectId || !worker.projectIds.includes(projectId)) throw new Error("The worker has no access to this project.");
      const waitMs = typeof input.waitMs === "number" && Number.isFinite(input.waitMs)
        ? Math.max(0, Math.min(input.waitMs, 5_000)) : 0;
      const deadline = Date.now() + waitMs;
      let claimed;
      do {
        claimed = store.claim({ ownerId: access.ownerId, workerId, workerKind: "external", projectId,
          leaseMs: cfg.leaseMs, ...(input.runId ? { runId: bounded(input.runId, "Run ID", 128) } : {}) });
        if (claimed || Date.now() >= deadline) break;
        await sleep(100);
      } while (true);
      if (!claimed) return { claim: null, retryAfterMs: claimRetryAfterMs(cfg) };
      const run = store.run(claimed.assignment.runId)!;
      if (run.status === "waiting") {
        store.updateRun(run.id, { status: "running", waitingReason: undefined, reason: undefined });
        store.insertEvent(run.id, "resumed", { text: "An external worker claimed work." });
      }
      let worktree: { id: string; path: string; branch: string; baseCommit: string } | undefined;
      if (claimed.assignment.capabilities.includes("edit")) {
        try {
          const created = await worktrees.create(run.projectPath);
          worktree = { id: created.id, path: created.path, branch: created.branch, baseCommit: created.baseCommit };
          store.setAttemptWorktree(claimed.attempt.id, worktree);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          store.submit({ attemptId: claimed.attempt.id, leaseToken: claimed.leaseToken, generation: claimed.attempt.generation,
            outcome: "failed", summary: `Could not create an isolated worktree: ${message}`, usage: { source: "reported-unverified" } });
          void advance(run.id);
          throw new Error(message);
        }
      }
      store.insertEvent(run.id, "claimed", {
        attemptId: claimed.attempt.id, assignmentId: claimed.assignment.id, workerId, generation: claimed.attempt.generation,
        ...(worktree ? { worktreeId: worktree.id } : {}),
        text: `An external worker claimed “${claimed.assignment.title}”.`,
      });
      return {
        claim: {
          runId: run.id,
          assignmentId: claimed.assignment.id,
          attemptId: claimed.attempt.id,
          generation: claimed.attempt.generation,
          leaseToken: claimed.leaseToken,
          deadlineAt: claimed.attempt.deadlineAt,
          workerId,
          assignment: {
            title: claimed.assignment.title, goal: claimed.assignment.goal, acceptance: claimed.assignment.acceptance,
            capabilities: claimed.assignment.capabilities, dependsOn: claimed.assignment.dependsOn,
            ...(claimed.assignment.connector ? { connector: claimed.assignment.connector } : {}),
            ...(claimed.assignment.model ? { model: claimed.assignment.model } : {}),
          },
          context: { goal: run.goal, projectPath: run.projectPath, dependencyResults: claimed.dependencyResults },
          ...(worktree ? { worktree } : {}),
        },
        retryAfterMs: claimRetryAfterMs(cfg),
      };
    },

    checkpoint(access: RunAccess, input: { attemptId: string; leaseToken: string; generation: number; summary?: string; artifacts?: unknown }):
      { attemptId: string; deadlineAt: string; generation: number } {
      const attempt = store.attempt(bounded(input.attemptId, "Attempt ID", 128));
      if (!attempt) throw new Error("The attempt was not found.");
      const run = accessible(access, store.run(attempt.runId));
      if (!run) throw new Error("The attempt was not found.");
      if (access.workerId && attempt.workerId !== access.workerId) throw new Error("This attempt belongs to another worker.");
      if (!Number.isSafeInteger(input.generation)) throw new Error("The lease generation is required.");
      const renewed = store.renew(attempt.id, bounded(input.leaseToken, "Lease token", 128), input.generation, config().leaseMs);
      store.recordProgress(attempt.id, bounded(input.summary ?? "Progress saved.", "Checkpoint summary", MAX_SUMMARY), artifacts(input.artifacts));
      return { attemptId: renewed.id, deadlineAt: renewed.deadlineAt, generation: renewed.generation };
    },

    async submitResult(access: RunAccess, input: {
      attemptId: string; leaseToken: string; generation: number; outcome: "completed" | "failed" | "released";
      summary?: string; result?: string; evidence?: string; usage?: unknown; artifacts?: unknown;
    }): Promise<{ status: string; attemptId: string; generation: number; assignmentStatus?: string; reason?: string }> {
      const attempt = store.attempt(bounded(input.attemptId, "Attempt ID", 128));
      if (!attempt) throw new Error("The attempt was not found.");
      const run = accessible(access, store.run(attempt.runId));
      if (!run) throw new Error("The attempt was not found.");
      if (access.workerId && attempt.workerId !== access.workerId) throw new Error("This attempt belongs to another worker.");
      if (input.outcome !== "completed" && input.outcome !== "failed" && input.outcome !== "released") {
        throw new Error("The outcome must be completed, failed or released.");
      }
      if (!Number.isSafeInteger(input.generation)) throw new Error("The lease generation is required.");
      const usage = input.usage && typeof input.usage === "object" ? input.usage as Record<string, unknown> : {};
      const reportedUsage: Record<string, unknown> = {
        ...(typeof usage.model === "string" ? { model: usage.model.slice(0, 200) } : {}),
        ...(typeof usage.account === "string" ? { account: usage.account.slice(0, 120) } : {}),
        ...(typeof usage.inputTokens === "number" ? { inputTokens: usage.inputTokens } : {}),
        ...(typeof usage.outputTokens === "number" ? { outputTokens: usage.outputTokens } : {}),
        ...(typeof usage.costUsd === "number" ? { costUsd: usage.costUsd } : {}),
        source: "reported-unverified",
      };
      let submitted: SubmitResult;
      try {
        submitted = store.submit({
          attemptId: attempt.id,
          leaseToken: bounded(input.leaseToken, "Lease token", 128),
          generation: input.generation,
          outcome: input.outcome,
          summary: bounded(input.summary ?? "", "Summary", MAX_SUMMARY, false),
          ...(input.result !== undefined ? { result: bounded(input.result, "Result", MAX_RESULT, false) } : {}),
          ...(input.evidence !== undefined ? { evidence: bounded(input.evidence, "Evidence", MAX_SUMMARY, false) } : {}),
          usage: reportedUsage,
          artifacts: artifacts(input.artifacts),
          ...(access.workerId ? { workerObserved: "External worker self-report. Honeycomb did not verify this." } : {}),
        });
      } catch (error) {
        if (error instanceof RuntimeConflictError) throw error;
        throw error;
      }
      if (submitted.status === "stale") {
        void advance(run.id);
        return { status: "stale", attemptId: attempt.id, generation: input.generation, reason: submitted.reason };
      }
      void advance(run.id);
      return { status: submitted.status, attemptId: attempt.id, generation: input.generation,
        assignmentStatus: submitted.assignment.status };
    },

    async cancel(access: RunAccess, runId: string): Promise<RunView | undefined> {
      const run = accessible(access, store.runForOwner(access.ownerId, runId));
      if (!run) return undefined;
      if (terminal(run.status)) return view(run);
      store.updateRun(run.id, { status: "cancelling", cancelRequested: true, reason: "Cancellation requested." });
      store.insertEvent(run.id, "cancelling", { text: "Cancellation requested." });
      for (const [attemptId, controller] of controllers) {
        if (store.attempt(attemptId)?.runId === run.id) controller.abort();
      }
      store.cancelOpenWork(run.id);
      store.updateRun(run.id, { status: "cancelled", finishedAt: new Date().toISOString(), summary: "The run was cancelled." });
      store.insertEvent(run.id, "cancelled", { text: "The run was cancelled. Saved worktrees and artifacts are kept." });
      return view(store.run(run.id)!);
    },

    async shutdown(): Promise<void> {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      nativeTasks.clear();
      const inflight = store.database.prepare("SELECT * FROM runs WHERE status IN ('planning', 'running', 'cancelling')").all();
      for (const raw of inflight) {
        const run = raw as Record<string, unknown>;
        const id = String(run.id);
        store.updateRun(id, { status: "interrupted", reason: "The Honeycomb runtime shut down explicitly. Saved work is kept.",
          error: "The runtime shut down during this run.", finishedAt: new Date().toISOString() });
        store.insertEvent(id, "interrupted", { text: "The background runtime shut down. Accepted jobs remain in the store." });
      }
      store.expireLeases();
    },

    expireLeases(): number {
      const count = store.expireLeases();
      if (count) {
        for (const run of store.database.prepare("SELECT DISTINCT run_id FROM attempts WHERE status = 'expired'").all()) {
          void advance(String((run as Record<string, unknown>).run_id));
        }
      }
      return count;
    },

    view,
    advance,
  };

  return service;
}

export type RuntimeService = ReturnType<typeof createRuntimeService>;
export type { AttemptRecord, RunRecord, SubmitResult };
