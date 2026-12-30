import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { WorktreeManager } from "../service/worktree.js";
import { classifyFailure } from "../shared/capacity-learning.js";
import {
  APPLY_STATUSES, ROUTE_DISCOVERY_META_KEY, ROUTE_PROBLEM_TTL_MS,
  claimRetryAfterMs, inputHash, isCoordinationAllowed, isEditingAllowed, isModelAllowed, parseRouteId, runUrl, sameProject,
  selectConfiguredRoute, type ApplyStatus, type AssignmentCapability, type ConnectorProbe, type RouteAvailability,
  type RunAccessMode, type RuntimeApplySummary, type RuntimeApplyView, type RuntimeConfig, type RuntimePlan,
  type RuntimeRunView as RunView, type WaitingReason, type WorkerExecutionMode,
} from "../shared/runtime.js";
import { activityText } from "../shared/activity.js";
import type { RuntimeActivityEvent, RuntimeExecutor } from "./executor.js";
import {
  newId, newToken, RuntimeConflictError, RuntimeStore, tokenHash,
  type ApplyRequestRecord, type AssignmentRecord, type AttemptRecord, type ClaimResult, type RouteProblem, type RunRecord,
  type SubmitResult, type WorkerRecord,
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
const ACTIVITY_KINDS: ReadonlySet<string> = new Set(["started", "stopping", "tool_call", "tool_result", "test_result", "notice", "error", "finished"]);
const ACTIVITY_STATES: ReadonlySet<string> = new Set(["started", "completed", "failed", "awaiting-approval"]);
const MAX_ACTIVITY_TEXT = 2_000;
const MAX_ACTIVITY_DETAIL = 500;
const MAX_ACTIVITY_TOOL = 120;
const MAX_APPLY_PATCH = 200_000;
// Keep one list_applies answer well below the 2 MB local IPC line limit.
const MAX_APPLY_LIST_PATCH = 600_000;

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
  /** A route that executes every assignment. Defaults to the coordinator route when one is given. */
  worker?: string;
  /** The access the caller requires: read-only or editing in a worktree. */
  access?: string;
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

export interface WorkAsWorkerInput {
  projectId?: string;
  workerId?: string;
  name?: string;
  capabilities?: readonly string[];
  waitMs?: number;
  mode?: string;
  route?: string;
  runId?: string;
  defaultMode?: string;
  defaultRoute?: string;
}

export type WorkerClaim = NonNullable<ClaimView["claim"]>;

export type WorkAsWorkerResult =
  | { workerId: string; mode: "idle"; claim: null; retryAfterMs: number; reason?: string }
  | { workerId: string; mode: "self"; claim: WorkerClaim; retryAfterMs: number }
  | { workerId: string; mode: "delegated"; runId: string; assignmentId: string; attemptId: string; route: string; status: string };

export interface SavedRouteView extends RouteAvailability {
  id: string;
  connector: string;
  model: string;
  kind: "exact";
  billing: string;
  role: "coordinator" | "worker" | "none";
  /** Roles the saved policy gives this route. */
  roles: Array<"coordinator" | "worker">;
  /** Roles this connector can actually serve. */
  supportedRoles: Array<"coordinator" | "worker">;
  canEdit: boolean;
  canCoordinate: boolean;
  /** When route discovery last ran, ISO 8601. Absent when discovery has never run. */
  checkedAt?: string;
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

function parseWorkerMode(value: string, label: string): WorkerExecutionMode {
  const text = value.trim();
  if (text !== "self" && text !== "delegate") throw new Error(`${label} must be self or delegate.`);
  return text;
}

function parseAccess(value: unknown): RunAccessMode | undefined {
  if (value === undefined) return undefined;
  if (value !== "read" && value !== "edit") throw new Error("The access must be read or edit.");
  return value;
}

function applySummary(record: ApplyRequestRecord): RuntimeApplySummary {
  return {
    applyId: record.id,
    attemptId: record.attemptId,
    status: record.status,
    branch: record.branch,
    targetCommit: record.targetCommit,
    ...(record.commit ? { commit: record.commit } : {}),
    ...(record.reason ? { reason: record.reason } : {}),
    requestedAt: record.requestedAt,
    ...(record.decidedAt ? { decidedAt: record.decidedAt } : {}),
  };
}

function applyView(record: ApplyRequestRecord, run: RunRecord | undefined, includePatch = true): RuntimeApplyView {
  return {
    ...applySummary(record),
    runId: record.runId,
    worktreeId: record.worktreeId,
    ...(run ? { projectId: run.projectId, projectPath: run.projectPath, goal: run.goal } : {}),
    ...(includePatch && record.patch !== undefined ? { patch: record.patch } : {}),
    ...(includePatch && record.patchTruncated ? { patchTruncated: true } : {}),
  };
}

function routeIdText(value: string, label: string): string {
  const route = bounded(value, label, 300);
  if (!parseRouteId(route)) throw new Error(`${label} must be a connector/model route ID.`);
  return route;
}

function workerCapabilities(requested?: readonly string[]): AssignmentCapability[] {
  const capabilities: AssignmentCapability[] = [...new Set(requested ?? ["read"])].map((capability) => {
    if (capability !== "read" && capability !== "edit") throw new Error("A worker capability must be read or edit.");
    return capability;
  });
  if (!capabilities.length) throw new Error("A worker needs at least one capability.");
  return capabilities;
}

export function createRuntimeService(options: RuntimeServiceOptions) {
  const { store, executor, worktrees } = options;
  const advancing = new Set<string>();
  const advanceAgain = new Set<string>();
  const dispatching = new Set<string>();
  const planning = new Set<string>();
  const controllers = new Map<string, AbortController>();
  const nativeTasks = new Map<string, { runId: string; edit: boolean }>();
  const timers = new Set<NodeJS.Timeout>();
  let probeCache: { at: number; key: string; values: Map<string, ConnectorProbe> } | undefined;
  /** Set by shutdown. No queued pump or timer may touch the store after it closes. */
  let stopped = false;

  const log = options.log ?? ((message: string) => console.error(message));
  const config = () => options.config();

  function notify(notification: RuntimeNotification): void {
    try { options.notify?.(notification); } catch (error) { log(`Could not notify: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** Validates and sanitizes one live-activity observation. Identity comes from the caller, never the connector. */
  function activityRecord(event: RuntimeActivityEvent, identity: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!event || !ACTIVITY_KINDS.has(event.kind)) return undefined;
    const text = activityText(event.text, MAX_ACTIVITY_TEXT);
    const tool = typeof event.tool === "string" ? activityText(event.tool, MAX_ACTIVITY_TOOL) : "";
    const detail = typeof event.detail === "string" ? activityText(event.detail, MAX_ACTIVITY_DETAIL) : "";
    if (!text && !detail) return undefined;
    return {
      ...identity,
      kind: event.kind,
      text,
      ...(typeof event.state === "string" && ACTIVITY_STATES.has(event.state) ? { state: event.state } : {}),
      ...(tool ? { tool } : {}),
      ...(detail ? { detail } : {}),
      ...(typeof event.at === "string" ? { observedAt: event.at } : {}),
    };
  }

  /** Records live activity durably. Failures never break the run that emitted them. */
  function recordActivity(runId: string, event: RuntimeActivityEvent, identity: Record<string, unknown>): void {
    try {
      const run = store.run(runId);
      if (!run || terminal(run.status)) return;
      const data = activityRecord(event, identity);
      if (data) store.insertActivity(runId, data);
    } catch (error) {
      log(`Could not record activity: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const ROUTE_PROBLEM_DEFAULT_ACTION = `Sign in with the connector's CLI in a terminal, then retry. Honeycomb clears this note after a successful run or ${ROUTE_PROBLEM_TTL_MS / 60_000} minutes.`;

  function authProblem(problem: RouteProblem): RouteAvailability {
    return { status: "auth-required", detail: problem.detail,
      action: problem.action ?? ROUTE_PROBLEM_DEFAULT_ACTION };
  }

  /** A sign-in failure is durable evidence. It clears on the next accepted result or after the hold window. */
  function noteRouteProblem(connector: string, text: string | undefined): void {
    if (!connector || !text) return;
    if (classifyFailure({ text }) !== "billing_or_auth") return;
    store.recordRouteProblem({ connector, detail: text.slice(0, 1_000),
      action: `Sign in with the connector's CLI in a terminal, then refresh Connectors. Honeycomb clears this note after a successful run or ${ROUTE_PROBLEM_TTL_MS / 60_000} minutes.` });
  }

  function schedule(runId: string, ms: number): void {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (stopped) return;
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
      ...(run.coordinatorModel ? { coordinatorModel: run.coordinatorModel } : {}),
      ...(run.access ? { access: run.access } : {}),
      ...(run.routeId ? { routeId: run.routeId } : {}),
      ...(run.workerRoute ? { workerRoute: run.workerRoute } : {}),
      ...(run.status === "interrupted" ? { recovery: { state: "interrupted" as const, replayed: false as const,
        action: "Review the saved attempts and start a new run to continue. Honeycomb did not replay the provider launch." } }
        : run.status === "cancelled" && /across a runtime restart|cancellation was requested/i.test(run.reason ?? "")
          ? { recovery: { state: "cancelled" as const, replayed: false as const,
            action: "The run was cancelled across a restart. Start a new run if you still need it." } }
          : {}),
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
            ...(attempt.connector ? { connector: attempt.connector } : {}),
            ...(attempt.model ? { model: attempt.model } : {}),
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
      applies: store.applyRequestsForRun(run.id).map(applySummary),
      ...(plan ? { plan: { revision: plan.revision, summary: plan.plan.summary } } : {}),
      events: events.map((event) => ({ sequence: event.sequence, type: event.type, at: event.at, data: event.data })),
      nextEventCursor: events.at(-1)?.sequence ?? after,
    };
  }

  /** Candidate worker routes in saved order. A config without worker routes uses each connector's first model. */
  function workerRouteCandidates(cfg: RuntimeConfig): Array<{ connector: string; model: string }> {
    if (cfg.workerRoutes.length) {
      return cfg.workerRoutes.flatMap((route) => {
        const parsed = parseRouteId(route);
        return parsed && isModelAllowed(cfg, parsed.connector, parsed.model) ? [parsed] : [];
      });
    }
    return cfg.connectors.flatMap((entry) => {
      const model = entry.models[0];
      return model && isModelAllowed(cfg, entry.connector, model) ? [{ connector: entry.connector, model }] : [];
    });
  }

  /** First saved worker route the policy allows to edit a worktree. */
  function resolveEditableWorkerRoute(cfg: RuntimeConfig): { connector: string; model: string } | undefined {
    return workerRouteCandidates(cfg).find((route) => isEditingAllowed(cfg, route.connector));
  }

  /** First saved worker route the policy allows to carry out read-only work. */
  function resolveReadWorkerRoute(cfg: RuntimeConfig): { connector: string; model: string } | undefined {
    return workerRouteCandidates(cfg).find((route) => isCoordinationAllowed(cfg, route.connector));
  }

  /**
   * Resolves an explicit route requirement. Both parts must match exactly. A connector without a
   * model uses that connector's first saved worker route; a model without a connector must match an
   * exact model in the worker order. Nothing here substitutes another connector or model.
   */
  function resolveWorkerRoute(cfg: RuntimeConfig, connector?: string, model?: string): { connector: string; model: string } | undefined {
    if (connector && model) {
      return isModelAllowed(cfg, connector, model) ? { connector, model } : undefined;
    }
    if (connector) {
      for (const route of cfg.workerRoutes) {
        const parsed = parseRouteId(route);
        if (parsed && parsed.connector === connector && isModelAllowed(cfg, parsed.connector, parsed.model)) return parsed;
      }
      // A configuration without a saved worker order uses the connector's catalog order only.
      if (!cfg.workerRoutes.length) {
        const models = cfg.connectors.find((entry) => entry.connector === connector)?.models ?? [];
        return models[0] ? { connector, model: models[0] } : undefined;
      }
      return undefined;
    }
    if (model) {
      for (const route of cfg.workerRoutes) {
        const parsed = parseRouteId(route);
        if (parsed && parsed.model === model && isModelAllowed(cfg, parsed.connector, parsed.model)) return parsed;
      }
      return undefined;
    }
    for (const route of cfg.workerRoutes) {
      const parsed = parseRouteId(route);
      if (parsed && isModelAllowed(cfg, parsed.connector, parsed.model)) return parsed;
    }
    return undefined;
  }

  function capabilityBlock(cfg: RuntimeConfig, connector: string, role: "coordinator" | "worker",
    probe?: ConnectorProbe): RouteAvailability | undefined {
    const entry = cfg.connectors.find((candidate) => candidate.connector === connector);
    if (!entry) {
      return { status: "unsupported-capability", detail: `${connector} is not in the saved connector list.`,
        action: "Choose a connector that the saved configuration lists." };
    }
    if (role === "coordinator" && (entry.coordinate === false || probe?.canCoordinate === false)) {
      return { status: "unsupported-capability",
        detail: `${connector} runs only with edit access in Honeycomb, so it cannot plan a run or do read-only work.`,
        action: "Choose a coordinator-capable connector. Use this connector only for editing work in a worktree." };
    }
    return undefined;
  }

  /** The route every assignment must use when the caller named one. */
  function requiredAssignmentRoute(cfg: RuntimeConfig, run: RunRecord): { connector: string; model: string } | undefined {
    const requested = run.workerRoute ?? run.routeId;
    if (!requested) return undefined;
    const parsed = parseRouteId(requested);
    return parsed && isModelAllowed(cfg, parsed.connector, parsed.model) ? parsed : undefined;
  }

  /**
   * A route the caller chose explicitly must still be in the saved order that admitted it. A config
   * reload can remove a route, so planning checks again instead of running a withdrawn route or
   * silently substituting another one.
   */
  function explicitRoutePermitted(cfg: RuntimeConfig, route: string, role: "coordinator" | "worker"): boolean {
    const parsed = parseRouteId(route);
    if (!parsed || !isModelAllowed(cfg, parsed.connector, parsed.model)) return false;
    const order = role === "coordinator" ? cfg.coordinatorRoutes : cfg.workerRoutes;
    return order.includes(route) || (!order.length && routeAllowed(cfg, route, false));
  }

  async function probeConnectors(cfg: RuntimeConfig): Promise<Map<string, ConnectorProbe>> {
    const availability = executor.availability;
    if (!availability) return new Map();
    const key = `${cfg.revision}:${cfg.connectors.map((entry) => entry.connector).join(",")}`;
    if (probeCache && probeCache.key === key && Date.now() - probeCache.at < 5_000) return probeCache.values;
    const entries = await Promise.all(cfg.connectors.map(async (entry): Promise<[string, ConnectorProbe]> => {
      try {
        return [entry.connector, await availability.call(executor, entry.connector)];
      } catch (error) {
        return [entry.connector, { status: "missing-executable",
          detail: error instanceof Error ? error.message : String(error) }];
      }
    }));
    const values = new Map(entries);
    const at = Date.now();
    probeCache = { at, key, values };
    store.setMeta(ROUTE_DISCOVERY_META_KEY, new Date(at).toISOString());
    return values;
  }

  /** Availability of one saved route for one role, from discovery and recorded sign-in evidence. */
  async function routeAvailability(cfg: RuntimeConfig, route: string, role: "coordinator" | "worker"): Promise<RouteAvailability | undefined> {
    const parsed = parseRouteId(route);
    if (!parsed) return undefined;
    const probe = (await probeConnectors(cfg)).get(parsed.connector);
    const capability = capabilityBlock(cfg, parsed.connector, role, probe);
    if (capability) return capability;
    if (probe && probe.status !== "ready") return probe;
    const problem = store.routeProblems().find((entry) => entry.connector === parsed.connector);
    if (problem) return authProblem(problem);
    return { status: "ready" };
  }

  function routeAllowed(cfg: RuntimeConfig, route: string, editing: boolean): boolean {
    const parsed = parseRouteId(route);
    return Boolean(parsed && isModelAllowed(cfg, parsed.connector, parsed.model) && (!editing || isEditingAllowed(cfg, parsed.connector)));
  }

  /**
   * A retry never changes an explicit route requirement. Rotation is only allowed for a route the
   * saved policy chose, so a caller who named a connector/model keeps that exact route.
   */
  function nextRouteFor(cfg: RuntimeConfig, assignment: AssignmentRecord, run: RunRecord): { connector: string; model: string } | undefined {
    if (run.routeId || run.workerRoute) return undefined;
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

  function assertPermittedWorkerRoute(cfg: RuntimeConfig, route: string, label: string): void {
    if (!explicitRoutePermitted(cfg, route, "worker")) {
      throw new Error(`${label} is not permitted by the saved routing policy.`);
    }
  }

  async function resolveWorkWorker(access: RunAccess, input: WorkAsWorkerInput, cfg: RuntimeConfig):
    Promise<{ worker: WorkerRecord; projectId: string }> {
    const hasRegistrationDefaults = input.defaultMode !== undefined || input.defaultRoute !== undefined;
    const reuseWorkerId = access.workerId ?? (input.workerId !== undefined ? bounded(input.workerId, "Worker ID", 128) : undefined);
    if (reuseWorkerId) {
      if (access.workerId && input.workerId !== undefined && bounded(input.workerId, "Worker ID", 128) !== access.workerId) {
        throw new Error("A worker credential can use only its own worker.");
      }
      if (hasRegistrationDefaults) {
        throw new Error("defaultMode and defaultRoute can be set only when work_as_worker registers a new worker.");
      }
      const worker = store.worker(reuseWorkerId);
      if (!worker || worker.ownerId !== access.ownerId || worker.revoked) {
        throw new Error("The worker is not registered for this owner.");
      }
      const projectId = input.projectId !== undefined ? bounded(input.projectId, "Project ID", 128) : worker.projectIds[0];
      if (!projectId || !worker.projectIds.includes(projectId)) throw new Error("The worker has no access to this project.");
      return { worker, projectId };
    }
    if (input.projectId === undefined) {
      throw new Error("A project ID is required to register a new worker. Call scope_project first.");
    }
    const projectId = bounded(input.projectId, "Project ID", 128);
    let allowed = false;
    for (const root of cfg.allowedProjects) {
      try {
        const real = await realpath(resolve(root));
        if (service.projectIdFor(access.ownerId, real) === projectId) { allowed = true; break; }
      } catch { /* A missing allowed root matches nothing. */ }
    }
    if (!allowed) throw new Error("The project is not in Honeycomb's allowed project list. Call scope_project first.");
    const name = bounded(input.name ?? "MCP worker", "Worker name", 80);
    const capabilities = workerCapabilities(input.capabilities);
    const defaultMode = input.defaultMode !== undefined ? parseWorkerMode(input.defaultMode, "The worker default mode") : undefined;
    let defaultRoute: string | undefined;
    if (input.defaultRoute !== undefined) {
      defaultRoute = routeIdText(input.defaultRoute, "The worker default route");
      assertPermittedWorkerRoute(cfg, defaultRoute, "The worker default route");
    }
    const worker = store.registerWorker({
      id: newId("worker"), ownerId: access.ownerId, name, kind: "external", capabilities, projectIds: [projectId],
      ...(defaultMode ? { defaultMode } : {}), ...(defaultRoute ? { defaultRoute } : {}),
    });
    return { worker, projectId };
  }

  function nativeBusy(runId: string): boolean {
    return [...nativeTasks.values()].some((task) => task.runId === runId);
  }

  /**
   * Planning and native work share one limit, so the runtime never asks the run service for more
   * concurrent connector turns than the saved configuration allows. Extra runs wait as queued.
   */
  function freeSlots(): number {
    return config().maxConcurrentAssignments - planning.size - nativeTasks.size;
  }

  function hasCapacity(): boolean {
    return freeSlots() > 0;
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
    const refuse = (reason: string, message: string) => {
      store.updateRun(run.id, { status: "failed", reason: reason.slice(0, 500), error: message,
        finishedAt: new Date().toISOString() });
      store.insertEvent(run.id, "failed", { text: message });
      notify({ type: "failed", runId: run.id, title: "Honeycomb refused the plan", body: message });
    };
    // A saved route can be removed while the run waits for a slot. Fail with the route name;
    // never run a withdrawn route and never substitute one the caller did not choose.
    if (run.routeId && !explicitRoutePermitted(cfg, run.routeId, "coordinator")) {
      refuse("The requested coordinator is no longer permitted by the saved routing policy.",
        `${run.routeId} is not in the saved coordinator order. Add it to the route order, or start a new run without that coordinator.`);
      return;
    }
    if (run.workerRoute && !explicitRoutePermitted(cfg, run.workerRoute, "worker")) {
      refuse("The requested worker route is no longer permitted by the saved routing policy.",
        `${run.workerRoute} is not in the saved worker order. Add it to the route order, or start a new run with a route that is still saved.`);
      return;
    }
    let plan: RuntimePlan;
    const coordinator = selectConfiguredRoute(cfg, cfg.coordinatorRoutes, run.routeId);
    const required = requiredAssignmentRoute(cfg, run);
    if (coordinator) {
      const blocked = capabilityBlock(cfg, coordinator.connector, "coordinator",
        (await probeConnectors(cfg)).get(coordinator.connector));
      if (blocked) {
        refuse("The requested coordinator cannot plan this run.",
          `${blocked.detail}${blocked.action ? ` ${blocked.action}` : ""}`.trim());
        return;
      }
      store.updateRun(run.id, { coordinator: coordinator.connector, coordinatorModel: coordinator.model });
      try {
        plan = await executor.plan({
          goal: run.goal, prompt: run.prompt, projectPath: run.projectPath, route: coordinator, config: cfg,
          ...(required ? { requiredRoute: required } : {}), ...(run.access ? { access: run.access } : {}),
          onEvent: (event) => recordActivity(run.id, event, {
            phase: "planning", connector: coordinator.connector, model: coordinator.model,
          }),
        });
        store.clearRouteProblem(coordinator.connector);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        noteRouteProblem(coordinator.connector, message);
        store.updateRun(run.id, { status: "failed", error: message,
          reason: `Planning failed: ${message}`.slice(0, 500), finishedAt: new Date().toISOString() });
        store.insertEvent(run.id, "failed", { text: `Planning failed: ${message}` });
        notify({ type: "failed", runId: run.id, title: "Honeycomb planning failed", body: message });
        return;
      }
    } else {
      // A caller who named a coordinator must not silently get another planner.
      if (run.routeId) {
        refuse("The requested coordinator is not permitted by the saved routing policy.",
          `The saved coordinator order does not include ${run.routeId}. Update the saved route order, or start the run without that coordinator.`);
        return;
      }
      if (run.access === "edit") {
        const route = resolveEditableWorkerRoute(cfg);
        if (!route) {
          const message = "No editing route is configured in Honeycomb. Add an editing route or start a read-only run.";
          store.updateRun(run.id, { status: "failed", reason: "No permitted editing route is configured.", error: message,
            finishedAt: new Date().toISOString() });
          store.insertEvent(run.id, "failed", { text: message });
          notify({ type: "failed", runId: run.id, title: "Honeycomb has no editing route", body: "Add an editing route and model in Honeycomb." });
          return;
        }
        const chosen = required ?? route;
        plan = {
          summary: "One editing assignment with the saved worker route.",
          assignments: [{ title: "Complete the requested work", goal: run.goal,
            acceptance: "The result answers the goal and changes are in the worktree.",
            dependsOn: [], capabilities: ["edit"], connector: chosen.connector, model: chosen.model }],
        };
      } else if (run.access === "read") {
        const route = resolveReadWorkerRoute(cfg);
        if (!route) {
          const message = "No read-only route is configured in Honeycomb. Use an editing run or add a route that can review.";
          store.updateRun(run.id, { status: "failed", reason: "No permitted read-only route is configured.", error: message,
            finishedAt: new Date().toISOString() });
          store.insertEvent(run.id, "failed", { text: message });
          notify({ type: "failed", runId: run.id, title: "Honeycomb has no read-only route", body: "Add a route that can review in Honeycomb." });
          return;
        }
        const chosen = required ?? route;
        plan = {
          summary: "One read-only assignment with the saved worker route.",
          assignments: [{ title: "Complete the requested work", goal: run.goal, acceptance: "The result answers the goal.",
            dependsOn: [], capabilities: ["read"], connector: chosen.connector, model: chosen.model }],
        };
      } else {
        const route = resolveWorkerRoute(cfg);
        if (!route) {
          store.updateRun(run.id, { status: "failed", reason: "No permitted route is configured.", error: "No permitted route is configured.",
            finishedAt: new Date().toISOString() });
          store.insertEvent(run.id, "failed", { text: "No permitted connector and model route is configured in Honeycomb." });
          notify({ type: "failed", runId: run.id, title: "Honeycomb has no route", body: "Configure an allowed connector and model in Honeycomb." });
          return;
        }
        const chosen = required ?? route;
        plan = {
          summary: "One read-only assignment with the saved worker route.",
          assignments: [{ title: "Complete the requested work", goal: run.goal, acceptance: "The result answers the goal.",
            dependsOn: [], capabilities: ["read"], connector: chosen.connector, model: chosen.model }],
        };
      }
    }
    if (run.access === "edit" && !plan.assignments.some((assignment) => assignment.capabilities.includes("edit"))) {
      refuse("The plan did not include an editing assignment.",
        "The caller required edit access, but the coordinator planned read-only work. Start a new run with a clear editing request.");
      return;
    }
    if (run.access === "read" && plan.assignments.some((assignment) => assignment.capabilities.includes("edit"))) {
      refuse("The plan included an editing assignment for a read-only run.",
        "The caller required read-only work, but the coordinator planned an edit. Change the request or start a run without read-only access.");
      return;
    }
    if (plan.assignments.length > cfg.maxAssignmentsPerRun) {
      refuse("The plan exceeds the saved assignment limit.",
        `The plan has ${plan.assignments.length} assignments; the limit is ${cfg.maxAssignmentsPerRun}.`);
      return;
    }
    const probes = await probeConnectors(cfg);
    for (const assignment of plan.assignments) {
      const editing = assignment.capabilities.includes("edit");
      let route: { connector: string; model: string } | undefined;
      if (required) {
        // An explicit coordinator or worker route is binding. Refuse a changed plan instead of
        // running another connector that the caller did not choose.
        if ((assignment.connector && assignment.connector !== required.connector) ||
            (assignment.model && assignment.model !== required.model)) {
          refuse("The plan changed the route the caller required.",
            `The caller required ${required.connector}/${required.model}, but the plan named ` +
            `${assignment.connector ?? "(saved route)"}${assignment.model ? `/${assignment.model}` : ""}. Honeycomb did not run a different route.`);
          return;
        }
        route = required;
      } else {
        route = resolveWorkerRoute(cfg, assignment.connector, assignment.model);
        if (!route) {
          refuse("The plan used a route outside policy.",
            `The plan chose a connector or model that the saved policy does not permit: ${assignment.connector ?? "saved route"}${assignment.model ? `/${assignment.model}` : ""}.`);
          return;
        }
        if (cfg.workerRoutes.length && !cfg.workerRoutes.includes(`${route.connector}/${route.model}`)) {
          refuse("The plan used a route outside the saved worker order.",
            `${route.connector}/${route.model} is not in the saved worker order. Add it to the route order, or let the plan use a saved route.`);
          return;
        }
      }
      if (editing && !isEditingAllowed(cfg, route.connector)) {
        refuse("The plan used an editing route without edit access.",
          `The plan asked ${route.connector} to edit, but that connector has no worktree edit access in the saved policy.`);
        return;
      }
      if (!editing && (probes.get(route.connector)?.canCoordinate === false || !isCoordinationAllowed(cfg, route.connector))) {
        refuse("The plan used an editing-only connector for read-only work.",
          `${route.connector} runs only with edit access in Honeycomb, so it cannot carry out a read-only assignment. Choose a connector that supports review, or request an editing task in a worktree.`);
        return;
      }
      assignment.connector = route.connector;
      assignment.model = route.model;
    }
    store.storePlan(run.id, 1, plan, (connector, model) => resolveWorkerRoute(cfg, connector, model));
    store.updateRun(run.id, { status: "running", startedAt: run.startedAt ?? new Date().toISOString(), summary: plan.summary });
    store.insertEvent(run.id, "planned", { text: plan.summary, assignments: plan.assignments.length,
      ...(required ? { requiredRoute: `${required.connector}/${required.model}` } : {}) });
  }

  async function dispatchNative(run: RunRecord, assignment: AssignmentRecord, route: { connector: string; model: string }): Promise<void> {
    const cfg = config();
    const editing = assignment.capabilities.includes("edit");
    // Planning and dispatch are separate turns. A config reload can withdraw an explicit route
    // in between, so check the saved order again before a provider launch.
    const explicit = run.workerRoute ? { route: run.workerRoute, role: "worker" as const }
      : run.routeId ? { route: run.routeId, role: "coordinator" as const } : undefined;
    if (explicit && !explicitRoutePermitted(cfg, explicit.route, explicit.role)) {
      await setWaiting(run, "authorization",
        `The saved policy no longer includes ${explicit.route}. The assignment is kept; add the route back or start a new run.`);
      return;
    }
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
    if (!hasCapacity()) return;
    dispatching.add(assignment.id);
    let claim: ClaimResult;
    try {
      claim = store.claimNative(assignment.id, `native-${run.ownerId}`, Math.max(cfg.leaseMs * 4, 5 * 60_000));
    } catch (error) {
      dispatching.delete(assignment.id);
      log(`Could not lease ${assignment.id} for native work: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    await startNativeAttempt(run, assignment, route, claim);
  }

  async function startNativeAttempt(run: RunRecord, assignment: AssignmentRecord, route: { connector: string; model: string },
    claim: ClaimResult, options: { delegatedBy?: string } = {}): Promise<void> {
    const editing = assignment.capabilities.includes("edit");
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
      connector: route.connector, model: route.model,
      ...(options.delegatedBy ? { delegatedBy: options.delegatedBy } : {}),
      text: `Assigned “${assignment.title}” to ${route.connector}/${route.model}.`,
    });
    const dependencies = claim.dependencyResults.map((entry) => `Earlier result “${entry.title}”:\n${entry.result}`).join("\n\n");
    // The caller's full request always reaches the worker. A coordinator cannot drop an exact output,
    // format or tool restriction by paraphrasing the goal.
    const prompt = [
      `Assignment: ${assignment.title}`,
      `Goal: ${assignment.goal}`,
      `Acceptance: ${assignment.acceptance}`,
      `Project: ${run.projectPath}`,
      `Original request:\n${run.prompt}`,
      "The original request is binding. Keep every output, format, scope and tool restriction it states. Do not inspect files, run commands or edit anything unless the assignment needs it.",
      ...(dependencies ? [`Context from accepted earlier assignments:\n${dependencies}`] : []),
      "Do the assignment. Finish with a short summary of what you did and any evidence the acceptance criteria are met.",
    ].join("\n\n").slice(0, MAX_PROMPT);
    dispatching.delete(assignment.id);
    void executor.run({ run, assignment, connector: route.connector, model: route.model, prompt,
      projectPath: run.projectPath, ...(worktree ? { worktree } : {}), signal: controller.signal,
      onEvent: (event) => recordActivity(run.id, event, {
        phase: "attempt", attemptId: claim.attempt.id, assignmentId: assignment.id,
        generation: claim.attempt.generation, connector: route.connector, model: route.model,
      }) })
      .then((result) => {
        controllers.delete(claim.attempt.id);
        nativeTasks.delete(claim.attempt.id);
        const attempt = store.attempt(claim.attempt.id);
        if (!attempt || attempt.status !== "leased" || controller.signal.aborted) return;
        if (result.status === "completed") store.clearRouteProblem(route.connector);
        else noteRouteProblem(route.connector, result.text);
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
        noteRouteProblem(route.connector, message);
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
    if (stopped) return;
    let run = store.run(runId);
    if (!run || terminal(run.status) || run.status === "cancelling") return;
    if (run.status === "queued") {
      // Planning runs a connector, so it takes a shared slot. Extra runs stay queued and start
      // when a slot frees; a concurrent start never throws an active-run error.
      if (!hasCapacity()) return;
      planning.add(run.id);
      try {
        await planRun(run);
      } finally {
        planning.delete(run.id);
        setImmediate(pump);
      }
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
      const last = failedAttempts.at(-1);
      const usedRoute = last?.connector && last.model ? `${last.connector}/${last.model}`
        : assignment.connector ? `${assignment.connector}/${assignment.model}` : "the saved route";
      if (failedAttempts.length >= cfg.maxAttemptsPerAssignment) {
        await setWaiting(store.run(runId) ?? run, "worker availability",
          `“${assignment.title}” used its ${cfg.maxAttemptsPerAssignment} allowed attempts on ${usedRoute}. ` +
          `Last failure: ${(last?.result ?? "no message").slice(0, 300)}`);
        return;
      }
      // A sign-in or billing failure needs the owner, not another identical launch.
      if (last && classifyFailure({ text: last.result }) === "billing_or_auth") {
        noteRouteProblem(assignment.connector ?? "", last.result ?? "");
        await setWaiting(store.run(runId) ?? run, "worker availability",
          `“${assignment.title}” on ${usedRoute} needs sign-in or billing access. ${(last.result ?? "").slice(0, 300)}`.trim());
        return;
      }
      const next = nextRouteFor(cfg, assignment, run);
      if (next) store.setAssignmentRoute(assignment.id, next.connector, next.model);
      const retryRoute = next ? `${next.connector}/${next.model}` : usedRoute;
      store.reassign(assignment.id, `Replacing attempt ${failedAttempts.length} for “${assignment.title}” on ${retryRoute}.`);
      store.updateRun(runId, { status: "running", reason: undefined });
      notify({ type: "reassigned", runId, title: "Honeycomb replaced a worker",
        body: `“${assignment.title}” will use ${retryRoute}. Earlier work is kept.` });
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
      if (!hasCapacity()) return;
      await dispatchNative(run, assignment, { connector: assignment.connector, model: assignment.model });
    }
  }

  async function advance(runId: string): Promise<void> {
    if (stopped) return;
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
      else if (hasCapacity()) setImmediate(pump);
    }
  }

  /**
   * Starts queued runs and resumes runs with ready work while a shared slot is free. A run never
   * fails only because another accepted run is active.
   */
  function pump(): void {
    if (stopped) return;
    if (freeSlots() <= 0) return;
    const queued = store.database.prepare("SELECT id FROM runs WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 16").all();
    for (const raw of queued) {
      if (freeSlots() <= 0) break;
      void advance(String((raw as Record<string, unknown>).id));
    }
    const free = freeSlots();
    if (free <= 0) return;
    const ready = store.database.prepare(`SELECT DISTINCT r.id FROM runs r JOIN assignments a ON a.run_id = r.id
      WHERE r.status = 'running' AND a.status = 'ready' ORDER BY r.created_at, r.rowid LIMIT ?`).all(free);
    for (const raw of ready) void advance(String((raw as Record<string, unknown>).id));
  }

  /** One saved route with its capability and discovery evidence. */
  async function routeList(cfg: RuntimeConfig): Promise<SavedRouteView[]> {
    const coordinatorRoutes = new Set(cfg.coordinatorRoutes);
    const workerRoutes = new Set(cfg.workerRoutes);
    const probes = await probeConnectors(cfg);
    const problems = new Map(store.routeProblems().map((problem) => [problem.connector, problem]));
    const storedCheckedAt = store.meta(ROUTE_DISCOVERY_META_KEY);
    const checkedAt = storedCheckedAt && Number.isFinite(Date.parse(storedCheckedAt)) ? storedCheckedAt : undefined;
    const list: SavedRouteView[] = [];
    for (const connector of cfg.connectors) {
      for (const model of connector.models) {
        const id = `${connector.connector}/${model}`;
        const roles: Array<"coordinator" | "worker"> = [];
        if (coordinatorRoutes.has(id)) roles.push("coordinator");
        if (workerRoutes.has(id)) roles.push("worker");
        const probe = probes.get(connector.connector);
        const supportedRoles = roles.filter((role) => !capabilityBlock(cfg, connector.connector, role, probe));
        let availability: RouteAvailability;
        if (!roles.length) {
          availability = { status: "excluded-by-policy",
            detail: "The saved route order does not include this route.",
            action: "Add it to the saved route order in Settings → Smart routing." };
        } else if (!supportedRoles.length) {
          availability = capabilityBlock(cfg, connector.connector, roles[0]!, probe)!;
        } else {
          const problem = problems.get(connector.connector);
          if (probe && probe.status !== "ready") availability = probe;
          else if (problem) availability = authProblem(problem);
          else availability = { status: "ready" };
        }
        // Capability comes from the adapter probe too. An old config without coordinate flags
        // must not make an editing-only adapter look like a coordinator.
        const canCoordinate = connector.coordinate !== false && probe?.canCoordinate !== false;
        const canEdit = connector.edit === true && probe?.canEdit !== false;
        list.push({ id, connector: connector.connector, model, kind: "exact",
          billing: connector.billing ?? "unknown",
          role: roles.includes("coordinator") ? "coordinator" : roles.includes("worker") ? "worker" : "none",
          roles, supportedRoles, canEdit, canCoordinate, ...(checkedAt ? { checkedAt } : {}), ...availability });
      }
    }
    return list;
  }

  async function externalClaimView(workerId: string, claimed: ClaimResult): Promise<{ claim: WorkerClaim; retryAfterMs: number }> {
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
      retryAfterMs: claimRetryAfterMs(config()),
    };
  }

  function queryRun(access: RunAccess, query: { runId?: string; projectId?: string }): RunRecord | undefined {
    return query.runId
      ? accessible(access, store.runForOwner(access.ownerId, query.runId))
      : accessible(access, access.workerId ? store.latestWorkerRun(access.workerId) : store.latestRun(access.ownerId, query.projectId));
  }

  const service = {
    store,

    projectIdFor(ownerId: string, path: string): string {
      return `project-${createHash("sha256").update(`${ownerId}\u0000${path.replace(/\\/g, "/").toLowerCase()}`).digest("hex").slice(0, 24)}`;
    },

    resume(): void {
      for (const run of (store.database.prepare("SELECT id FROM runs WHERE status = 'waiting'").all())) {
        void advance(String((run as Record<string, unknown>).id));
      }
      pump();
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

    async startRun(input: StartRunInput): Promise<{ run: RunRecord; created: boolean; warning?: string }> {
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
        if (!explicitRoutePermitted(cfg, input.coordinator, "coordinator")) {
          throw new Error("The requested coordinator is not permitted by the saved routing policy.");
        }
        coordinator = input.coordinator;
      }
      let worker: string | undefined;
      if (input.worker) {
        if (!explicitRoutePermitted(cfg, input.worker, "worker")) {
          throw new Error("The requested worker route is not permitted by the saved routing policy.");
        }
        worker = input.worker;
      }
      const access = parseAccess(input.access);
      const effective = worker ?? coordinator;
      if (effective) {
        const parsed = parseRouteId(effective);
        if (access === "edit" && (!parsed || !isEditingAllowed(cfg, parsed.connector))) {
          throw new Error(`${effective} cannot edit a worktree in the saved policy. Choose an editing route or scope the run for read-only work.`);
        }
        if (access === "read" && (!parsed || !isCoordinationAllowed(cfg, parsed.connector))) {
          throw new Error(`${effective} runs only with edit access in Honeycomb, so it cannot carry out read-only work. Choose a route that supports review or request edit access.`);
        }
      } else if (access === "edit" && !resolveEditableWorkerRoute(cfg)) {
        throw new Error("No saved worker route can edit a worktree. Add an editing route in the route order or request a read-only run.");
      } else if (access === "read" && !resolveReadWorkerRoute(cfg)) {
        throw new Error("No saved worker route supports read-only work. Use an editing run or add a route that can review.");
      }
      // A route that cannot launch is refused before a run is stored, with the step that unblocks it.
      // A recorded sign-in failure is a warning: the owner may have signed in since it was observed.
      let warning: string | undefined;
      for (const [route, role] of [[coordinator, "coordinator"], [worker, "worker"]] as const) {
        if (!route) continue;
        const availability = await routeAvailability(cfg, route, role);
        if (!availability || availability.status === "ready") continue;
        const text = `${availability.detail ?? "The requested route cannot run."}${availability.action ? ` ${availability.action}` : ""}`.trim();
        if (availability.status === "auth-required") { warning = text; continue; }
        throw new Error(text);
      }
      const hash = inputHash({ project: projectPath.toLowerCase(), goal, prompt,
        coordinator: coordinator ?? "", worker: worker ?? "", ...(access ? { access } : {}) });
      const run = store.createRun({
        id: newId("run"), ownerId: input.ownerId, projectId: input.projectId, projectPath,
        goal, prompt, requestId, inputHash: hash, configRevision: cfg.revision,
        ...(coordinator ? { routeId: coordinator } : {}),
        ...(worker ? { workerRoute: worker } : {}),
        ...(access ? { access } : {}),
      });
      if (run.created) {
        store.insertEvent(run.run.id, "dispatch-scheduled", { text: "Planning starts in the background.",
          ...(coordinator ? { coordinator } : {}), ...(worker ? { workerRoute: worker } : {}),
          ...(warning ? { warning } : {}) });
        setImmediate(() => void advance(run.run.id));
      }
      return { ...run, ...(warning ? { warning } : {}) };
    },

    async worktreeDiff(access: RunAccess, runId: string, attemptId: string) {
      const run = accessible(access, store.run(bounded(runId, "Run ID", 128)));
      const attempt = store.attempt(bounded(attemptId, "Attempt ID", 128));
      if (!run || !attempt || attempt.runId !== run.id) throw new Error("The run or attempt was not found.");
      if (attempt.status === "leased" || nativeTasks.has(attempt.id)) {
        throw new Error("Wait for the attempt to finish before reviewing its changes.");
      }
      if (!attempt.worktreeId || !attempt.worktreePath || !attempt.baseCommit) {
        throw new Error("This attempt has no recorded worktree to review.");
      }
      const diff = await worktrees.diff({ id: attempt.worktreeId, path: attempt.worktreePath,
        baseCommit: attempt.baseCommit, branch: "", state: "kept" });
      return { runId: run.id, attemptId: attempt.id, worktreePath: attempt.worktreePath, ...diff };
    },

    /** Saves a reviewed apply request. The desktop must approve it before the project changes. */
    async requestApply(access: RunAccess, input: { runId: string; attemptId: string }): Promise<RuntimeApplyView> {
      const run = accessible(access, store.runForOwner(access.ownerId, bounded(input.runId, "Run ID", 128)));
      const attempt = store.attempt(bounded(input.attemptId, "Attempt ID", 128));
      if (!run || !attempt || attempt.runId !== run.id) throw new Error("The run or attempt was not found.");
      if (attempt.status === "leased" || nativeTasks.has(attempt.id)) {
        throw new Error("Wait for the attempt to finish before requesting an apply.");
      }
      if (!attempt.worktreeId || !attempt.worktreePath || !attempt.baseCommit) {
        throw new Error("This attempt has no recorded worktree to apply.");
      }
      const review = await worktrees.reviewApply(attempt.worktreeId);
      if (!review.patch) throw new Error("The project branch already contains these changes.");
      const patchTruncated = review.patch.length > MAX_APPLY_PATCH;
      const record = store.createApplyRequest({
        runId: run.id, attemptId: attempt.id, worktreeId: attempt.worktreeId, ownerId: run.ownerId,
        token: review.token, branch: review.branch, targetCommit: review.targetCommit,
        patch: review.patch.slice(0, MAX_APPLY_PATCH), patchTruncated,
      });
      store.insertEvent(run.id, "apply-requested", {
        applyId: record.id, attemptId: attempt.id, branch: review.branch,
        text: "An apply was requested and waits for approval in the Honeycomb desktop.",
      });
      return applyView(record, run, false);
    },

    async listApplies(access: RunAccess, query: { runId?: string; applyId?: string; status?: string; limit?: number }): Promise<RuntimeApplyView[]> {
      const runId = query.runId !== undefined ? bounded(query.runId, "Run ID", 128) : undefined;
      const applyId = query.applyId !== undefined ? bounded(query.applyId, "Apply ID", 128) : undefined;
      const status = query.status === undefined || query.status === "all" ? undefined : query.status;
      if (status !== undefined && !(APPLY_STATUSES as readonly string[]).includes(status)) {
        throw new Error("The apply status is not valid.");
      }
      const limit = Math.min(Math.max(typeof query.limit === "number" && Number.isFinite(query.limit) ? Math.floor(query.limit) : 20, 1), 50);
      const records = store.listApplyRequests(access.ownerId, {
        ...(runId ? { runId } : {}), ...(applyId ? { applyId } : {}),
        ...(status ? { status: status as ApplyStatus } : {}), limit,
      });
      // One applyId answer carries its stored preview. Lists include previews only for pending
      // requests, and share a total patch budget so the IPC answer stays bounded.
      let patchBudget = applyId ? MAX_APPLY_PATCH : MAX_APPLY_LIST_PATCH;
      return records.map((record) => {
        const view = applyView(record, store.runForOwner(access.ownerId, record.runId), false);
        if (record.patch === undefined) return view;
        if (!applyId && record.status !== "pending") return view;
        if (patchBudget <= 0) return view;
        const patch = record.patch.slice(0, patchBudget);
        patchBudget -= patch.length;
        return {
          ...view, patch,
          ...(record.patchTruncated || patch.length < record.patch.length ? { patchTruncated: true } : {}),
        };
      });
    },

    /** Applies or rejects a pending request. A changed worktree is refused as stale. */
    async decideApply(access: RunAccess, input: { applyId: string; approve: boolean }): Promise<RuntimeApplyView> {
      const record = store.applyRequest(bounded(input.applyId, "Apply ID", 128));
      if (!record || record.ownerId !== access.ownerId) throw new Error("The apply request was not found.");
      const run = store.run(record.runId);
      if (!run) throw new Error("The run was not found.");
      if (record.status !== "pending") return applyView(record, run, false);
      const now = new Date().toISOString();
      if (!input.approve) {
        const updated = store.updateApplyRequest(record.id, {
          status: "rejected", decidedAt: now, reason: "The owner rejected the apply request.",
        });
        store.insertEvent(run.id, "apply-rejected", {
          applyId: record.id, attemptId: record.attemptId, text: "The owner rejected the apply request.",
        });
        return applyView(updated, run, false);
      }
      try {
        const result = await worktrees.apply(record.worktreeId, record.token);
        if (result.status === "stale") {
          const reason = "The worktree changed after this apply was requested. Request a fresh apply.";
          const updated = store.updateApplyRequest(record.id, { status: "stale", decidedAt: now, reason });
          store.insertEvent(run.id, "apply-stale", { applyId: record.id, attemptId: record.attemptId, text: reason });
          return applyView(updated, run, false);
        }
        const updated = store.updateApplyRequest(record.id, {
          status: "applied", decidedAt: now, commit: result.commit,
        });
        store.insertEvent(run.id, "applied", {
          applyId: record.id, attemptId: record.attemptId, commit: result.commit, branch: result.branch,
          text: `Applied the reviewed worktree as commit ${result.commit.slice(0, 12)} on ${result.branch}.`,
        });
        return applyView(updated, run, false);
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
        const updated = store.updateApplyRequest(record.id, { status: "failed", decidedAt: now, reason: message });
        store.insertEvent(run.id, "apply-failed", { applyId: record.id, attemptId: record.attemptId, text: message });
        return applyView(updated, run, false);
      }
    },

    async withdrawApply(access: RunAccess, input: { applyId: string }): Promise<RuntimeApplyView> {
      const record = store.applyRequest(bounded(input.applyId, "Apply ID", 128));
      if (!record || record.ownerId !== access.ownerId) throw new Error("The apply request was not found.");
      const run = store.run(record.runId);
      if (!run) throw new Error("The run was not found.");
      if (record.status !== "pending") return applyView(record, run, false);
      const reason = "The requester withdrew the apply request.";
      const updated = store.updateApplyRequest(record.id, {
        status: "withdrawn", decidedAt: new Date().toISOString(), reason,
      });
      store.insertEvent(run.id, "apply-withdrawn", { applyId: record.id, attemptId: record.attemptId, text: reason });
      return applyView(updated, run, false);
    },

    async get(access: RunAccess, query: { runId?: string; latest?: boolean; projectId?: string; eventsAfter?: number; eventLimit?: number }):
      Promise<RunView | undefined> {
      const after = Number.isSafeInteger(query.eventsAfter) && (query.eventsAfter ?? 0) >= 0 ? query.eventsAfter! : 0;
      const limit = Math.min(Math.max(query.eventLimit ?? 100, 1), 200);
      const run = queryRun(access, query);
      return run ? view(run, true, after, limit) : undefined;
    },

    /** Waits until the run finishes, needs attention, or the bounded wait ends. */
    async wait(access: RunAccess, query: { runId?: string; latest?: boolean; projectId?: string; eventsAfter?: number; eventLimit?: number; waitMs?: number }):
      Promise<RunView | undefined> {
      const after = Number.isSafeInteger(query.eventsAfter) && (query.eventsAfter ?? 0) >= 0 ? query.eventsAfter! : 0;
      const limit = Math.min(Math.max(query.eventLimit ?? 100, 1), 200);
      const waitMs = typeof query.waitMs === "number" && Number.isFinite(query.waitMs)
        ? Math.max(0, Math.min(Math.floor(query.waitMs), 30_000)) : 0;
      const deadline = Date.now() + waitMs;
      for (;;) {
        const run = queryRun(access, query);
        if (!run) return undefined;
        if (terminal(run.status) || run.status === "waiting" || Date.now() >= deadline) {
          return view(run, true, after, limit);
        }
        await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
      }
    },

    async latest(ownerId: string, projectId?: string): Promise<RunView | undefined> {
      const run = store.latestRun(ownerId, projectId);
      return run ? view(run) : undefined;
    },

    async list(ownerId: string, limit = 20, projectId?: string): Promise<RunView[]> {
      return store.listRuns(ownerId, Math.min(Math.max(limit, 1), 50), projectId).map((run) => view(run, false));
    },

    async routes(_ownerId: string): Promise<SavedRouteView[]> {
      return routeList(config());
    },

    /** The first ready route in the saved order that can serve every requested need. */
    async selectRoute(_ownerId: string, request: { model?: string; needs?: readonly string[] }) {
      const cfg = config();
      const needs = request.needs ?? [];
      const ordered = needs.includes("coordinator") ? cfg.coordinatorRoutes : cfg.workerRoutes;
      const ready = new Map((await routeList(cfg)).filter((entry) => entry.status === "ready")
        .map((entry) => [entry.id, entry]));
      for (const id of ordered) {
        const entry = ready.get(id);
        if (!entry) continue;
        if (request.model && entry.model !== request.model) continue;
        // An edit-only adapter cannot plan, coordinate or do a read-only chat or review.
        if ((needs.includes("coordinator") || needs.includes("chat") || needs.includes("review")) && !entry.canCoordinate) continue;
        if (needs.includes("edit") && !entry.canEdit) continue;
        return entry;
      }
      return undefined;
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
      const capabilities = workerCapabilities(input.capabilities);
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

    async workAsWorker(access: RunAccess, input: WorkAsWorkerInput): Promise<WorkAsWorkerResult> {
      const cfg = config();
      const requestedMode = input.mode !== undefined ? parseWorkerMode(input.mode, "The mode") : undefined;
      const requestedRoute = input.route !== undefined ? routeIdText(input.route, "The route") : undefined;
      const registering = !access.workerId && input.workerId === undefined;
      if (registering) {
        // A failed call must not leave a worker that the caller never learns about.
        const registrationMode = requestedMode
          ?? (input.defaultMode !== undefined ? parseWorkerMode(input.defaultMode, "The worker default mode") : undefined)
          ?? cfg.workerDefaultMode ?? "self";
        if (requestedRoute && registrationMode !== "delegate") {
          throw new Error("A route can be used only when work_as_worker delegates.");
        }
        if (requestedRoute) assertPermittedWorkerRoute(cfg, requestedRoute, "The requested route");
      }
      const { worker, projectId } = await resolveWorkWorker(access, input, cfg);
      const mode = requestedMode ?? worker.defaultMode ?? cfg.workerDefaultMode ?? "self";
      if (requestedRoute && mode !== "delegate") {
        throw new Error("A route can be used only when work_as_worker delegates.");
      }
      let delegatedRoute: string | undefined;
      if (mode === "delegate") {
        if (requestedRoute) {
          assertPermittedWorkerRoute(cfg, requestedRoute, "The requested route");
          delegatedRoute = requestedRoute;
        } else if (worker.defaultRoute) {
          assertPermittedWorkerRoute(cfg, worker.defaultRoute, "The worker default route");
          delegatedRoute = worker.defaultRoute;
        }
      }
      const waitMs = typeof input.waitMs === "number" && Number.isFinite(input.waitMs)
        ? Math.max(0, Math.floor(Math.min(input.waitMs, 5_000))) : 0;
      const runId = input.runId !== undefined ? bounded(input.runId, "Run ID", 128) : undefined;
      const delegate = mode === "delegate";
      const routeOverride = delegatedRoute ? parseRouteId(delegatedRoute) : undefined;
      const probes = delegate ? await probeConnectors(cfg) : undefined;
      let lastReason: string | undefined;
      const eligible = delegate ? (assignment: AssignmentRecord): boolean => {
        lastReason = undefined;
        const editing = assignment.capabilities.includes("edit");
        const planned = assignment.connector && assignment.model ? `${assignment.connector}/${assignment.model}` : undefined;
        const routeId = delegatedRoute ?? planned;
        if (!routeId) {
          lastReason = "The assignment has no permitted route.";
          return false;
        }
        const parsed = parseRouteId(routeId);
        if (!parsed) {
          lastReason = "The assignment has no permitted route.";
          return false;
        }
        if (delegatedRoute) {
          if (!explicitRoutePermitted(cfg, routeId, "worker")) {
            lastReason = `The saved routing policy no longer includes ${routeId}.`;
            return false;
          }
        } else {
          const run = store.run(assignment.runId);
          const explicit = run?.workerRoute ? { route: run.workerRoute, role: "worker" as const }
            : run?.routeId ? { route: run.routeId, role: "coordinator" as const } : undefined;
          if (explicit && !explicitRoutePermitted(cfg, explicit.route, explicit.role)) {
            lastReason = `The saved routing policy no longer includes ${explicit.route}.`;
            return false;
          }
        }
        if (!routeAllowed(cfg, routeId, editing)) {
          lastReason = editing
            ? `The saved policy does not permit ${routeId} to edit a worktree.`
            : `The saved routing policy no longer permits ${routeId}.`;
          return false;
        }
        if (!editing && (probes?.get(parsed.connector)?.canCoordinate === false || !isCoordinationAllowed(cfg, parsed.connector))) {
          lastReason = `${parsed.connector} runs only with edit access in Honeycomb, so it cannot carry out a read-only assignment.`;
          return false;
        }
        const budget = budgetBlocks(cfg, parsed.connector, parsed.model);
        if (budget.blocked) {
          lastReason = `The saved ${parsed.connector}/${parsed.model} budget is used up.`;
          return false;
        }
        return true;
      } : undefined;
      const deadline = Date.now() + waitMs;
      let claimed: ClaimResult | undefined;
      do {
        if (delegate && !hasCapacity()) {
          return { workerId: worker.id, mode: "idle", claim: null, retryAfterMs: claimRetryAfterMs(cfg),
            reason: "Honeycomb has no free execution slot right now." };
        }
        lastReason = undefined;
        claimed = store.claim({
          ownerId: access.ownerId, workerId: worker.id, workerKind: delegate ? "native" : "external",
          projectId, leaseMs: delegate ? Math.max(cfg.leaseMs * 4, 5 * 60_000) : cfg.leaseMs,
          ...(runId ? { runId } : {}), ...(eligible ? { eligible } : {}), ...(routeOverride ? { route: routeOverride } : {}),
        });
        if (claimed || Date.now() >= deadline) break;
        await sleep(100);
      } while (true);
      if (!claimed) {
        return { workerId: worker.id, mode: "idle", claim: null, retryAfterMs: claimRetryAfterMs(cfg),
          ...(lastReason ? { reason: lastReason } : {}) };
      }
      if (!delegate) {
        const view = await externalClaimView(worker.id, claimed);
        return { workerId: worker.id, mode: "self", ...view };
      }
      const assignment = claimed.assignment;
      const run = store.run(assignment.runId)!;
      const connector = claimed.attempt.connector ?? assignment.connector ?? routeOverride?.connector;
      const model = claimed.attempt.model ?? assignment.model ?? routeOverride?.model;
      if (!connector || !model) {
        store.submit({ attemptId: claimed.attempt.id, leaseToken: claimed.leaseToken, generation: claimed.attempt.generation,
          outcome: "failed", summary: "The delegated assignment has no permitted route.", usage: { source: "native" } });
        void advance(run.id);
        return { workerId: worker.id, mode: "idle", claim: null, retryAfterMs: claimRetryAfterMs(cfg),
          reason: "The assignment has no permitted route." };
      }
      if (run.status === "waiting") {
        store.updateRun(run.id, { status: "running", waitingReason: undefined, reason: undefined });
        store.insertEvent(run.id, "resumed", { text: "A worker delegated work to Honeycomb." });
      }
      dispatching.add(assignment.id);
      store.insertEvent(run.id, "delegated", {
        attemptId: claimed.attempt.id, assignmentId: assignment.id, workerId: worker.id,
        generation: claimed.attempt.generation, connector, model,
        text: `Worker “${worker.name}” delegated “${assignment.title}” to ${connector}/${model}.`,
      });
      await startNativeAttempt(run, assignment, { connector, model }, claimed, { delegatedBy: worker.id });
      return {
        workerId: worker.id, mode: "delegated", runId: run.id, assignmentId: assignment.id,
        attemptId: claimed.attempt.id, route: `${connector}/${model}`, status: store.run(run.id)?.status ?? "running",
      };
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
      return await externalClaimView(workerId, claimed);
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
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      nativeTasks.clear();
      planning.clear();
      const inflight = store.database.prepare("SELECT * FROM runs WHERE status IN ('planning', 'running', 'cancelling')").all();
      for (const raw of inflight) {
        const run = raw as Record<string, unknown>;
        const id = String(run.id);
        // A recorded cancellation stays cancelled across an explicit shutdown, as it does across
        // restart reconciliation. Do not relabel it as an ambiguous interruption.
        if (Number(run.cancel_requested) === 1 || String(run.status) === "cancelling") {
          store.updateRun(id, { status: "cancelled", reason: "The Honeycomb runtime shut down after cancellation was requested. No further provider work was started.",
            summary: "The run was cancelled.", finishedAt: new Date().toISOString() });
          store.cancelOpenWork(id);
          store.insertEvent(id, "cancelled", { text: "The runtime shut down after cancellation was requested. Saved worktrees and artifacts are kept." });
          continue;
        }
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
