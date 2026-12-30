import { createHash } from "node:crypto";

/**
 * The durable runtime's own vocabulary. Runs, assignments and attempts are persisted before any
 * caller is told they were accepted, so every value here must survive a process restart unchanged.
 */

export const RUN_STATUSES = [
  "queued", "planning", "running", "waiting", "cancelling", "completed", "failed", "cancelled", "interrupted",
] as const;
export type RunStatus = typeof RUN_STATUSES[number];

export const ASSIGNMENT_STATUSES = ["ready", "leased", "submitted", "accepted", "failed", "expired", "cancelled"] as const;
export type AssignmentStatus = typeof ASSIGNMENT_STATUSES[number];

export const ATTEMPT_STATUSES = ["leased", "submitted", "accepted", "failed", "expired", "cancelled"] as const;
export type AttemptStatus = typeof ATTEMPT_STATUSES[number];

export const WAITING_REASONS = ["worker availability", "quota reset", "authorization", "review"] as const;
export type WaitingReason = typeof WAITING_REASONS[number];

export const ASSIGNMENT_CAPABILITIES = ["read", "edit"] as const;
export type AssignmentCapability = typeof ASSIGNMENT_CAPABILITIES[number];

export type WorkerKind = "native" | "external";

/** The access a caller requests for a run. Absent lets the coordinator decide from the request. */
export const RUN_ACCESS_MODES = ["read", "edit"] as const;
export type RunAccessMode = typeof RUN_ACCESS_MODES[number];

/** The lifecycle of one reviewed-apply request from MCP. */
export const APPLY_STATUSES = ["pending", "applied", "rejected", "withdrawn", "stale", "failed"] as const;
export type ApplyStatus = typeof APPLY_STATUSES[number];

/** A compact apply record included in a run view. */
export interface RuntimeApplySummary {
  applyId: string;
  attemptId: string;
  status: ApplyStatus;
  branch: string;
  targetCommit: string;
  commit?: string;
  reason?: string;
  requestedAt: string;
  decidedAt?: string;
}

/** One reviewed-apply request. The patch is available while the request is pending. */
export interface RuntimeApplyView extends RuntimeApplySummary {
  runId: string;
  worktreeId: string;
  projectId?: string;
  projectPath?: string;
  goal?: string;
  patch?: string;
  patchTruncated?: boolean;
}

/** How work_as_worker handles a pulled assignment: the caller does it or Honeycomb delegates it. */
export const WORKER_EXECUTION_MODES = ["self", "delegate"] as const;
export type WorkerExecutionMode = typeof WORKER_EXECUTION_MODES[number];

export interface RuntimeConnector {
  connector: string;
  models: string[];
  /** True when this connector may edit a Git worktree. */
  edit?: boolean;
  /**
   * False when the adapter can only run with edit access, so the connector cannot plan a run or do
   * read-only work. Absent means the connector can coordinate.
   */
  coordinate?: boolean;
  /** A human label for billing. Never used for authorization. */
  billing?: string;
}

/** Why a saved route can or cannot run. A saved route is never "ready" only because it exists. */
export const ROUTE_STATUSES = ["ready", "missing-executable", "auth-required", "unsupported-capability", "excluded-by-policy"] as const;
/** How long recorded sign-in evidence stays active before Honeycomb clears it. */
export const ROUTE_PROBLEM_TTL_MS = 15 * 60_000;
/** Meta key holding the ISO timestamp of the last completed route discovery. */
export const ROUTE_DISCOVERY_META_KEY = "route-discovery-checked-at";
export type RouteStatus = typeof ROUTE_STATUSES[number];

export interface RouteAvailability {
  status: RouteStatus;
  /** What Honeycomb observed, in the user's words. */
  detail?: string;
  /** The exact step that unblocks the route, when there is one. */
  action?: string;
}

/** What an executor could discover about one connector before it launches work. */
export interface ConnectorProbe extends RouteAvailability {
  status: "ready" | "missing-executable" | "unsupported-capability";
  /** False when the adapter has no verified read-only mode. The saved config is not the only source. */
  canCoordinate?: boolean;
  canEdit?: boolean;
}

/**
 * A route model that means "use the connector's own saved model". Some connectors list no models,
 * so their only route names this value; the executor then sends no model override.
 */
export const CONNECTOR_DEFAULT_MODEL = "cli-default";

export interface RuntimeBudget {
  connector: string;
  model: string;
  limit: number;
  unit: "requests" | "tokens" | "usd" | "hours" | "credits";
  used: number;
  since: number;
  period: "day" | "month" | "manual";
  resetsAt?: number;
}

/**
 * The desktop owns the configuration. It writes this file for the runtime; the runtime never
 * invents an allowed project, connector or model. A missing file means nothing is allowed.
 */
export interface RuntimeConfig {
  revision: number;
  allowedProjects: string[];
  connectors: RuntimeConnector[];
  /** Honeycomb-owned install root. The runtime finds connectors the desktop installed here. */
  managedConnectorRoot?: string;
  /** A managed OpenCode executable, when the desktop downloaded one. */
  managedOpenCode?: string;
  /** Route IDs in policy order. A route is `connector/model`. */
  coordinatorRoutes: string[];
  workerRoutes: string[];
  maxConcurrentAssignments: number;
  maxAssignmentsPerRun: number;
  maxAttemptsPerAssignment: number;
  leaseMs: number;
  /** How long an external worker may take to claim before a native worker is used. */
  externalClaimWindowMs: number;
  /** App default for work_as_worker when the call and the worker set no mode. */
  workerDefaultMode: WorkerExecutionMode;
  budgets: RuntimeBudget[];
}

export const DEFAULT_RUNTIME_CONFIG: Omit<RuntimeConfig, "revision" | "allowedProjects"> = {
  connectors: [],
  coordinatorRoutes: [],
  workerRoutes: [],
  maxConcurrentAssignments: 2,
  maxAssignmentsPerRun: 12,
  maxAttemptsPerAssignment: 2,
  leaseMs: 120_000,
  externalClaimWindowMs: 3_000,
  workerDefaultMode: "self",
  budgets: [],
};

const MAX_PROJECTS = 100;
const MAX_CONNECTORS = 40;
const MAX_MODELS = 200;
const MAX_ROUTES = 200;
const MAX_BUDGETS = 100;
const MAX_TEXT = 300;

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max = MAX_TEXT): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) {
    throw new Error(`${label} must be text of 1 to ${max} characters.`);
  }
  return value.trim();
}

function pathText(value: unknown, label: string): string {
  const path = text(value, label, 2_000);
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(path)) throw new Error(`${label} must be an absolute path.`);
  return path;
}

function integer(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function stringList(value: unknown, label: string, maxItems: number, itemMax = MAX_TEXT): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be a list.`);
  if (value.length > maxItems) throw new Error(`${label} can hold at most ${maxItems} entries.`);
  const seen = new Set<string>();
  return value.map((entry) => {
    const item = text(entry, `An entry in ${label.toLowerCase()}`, itemMax);
    if (seen.has(item)) throw new Error(`${item} appears more than once in ${label.toLowerCase()}.`);
    seen.add(item);
    return item;
  });
}

function parseConnector(value: unknown): RuntimeConnector {
  const entry = record(value, "A connector");
  const connector = text(entry.connector, "Connector ID", 64);
  const models = stringList(entry.models, `Models for ${connector}`, MAX_MODELS, 200);
  if (entry.edit !== undefined && typeof entry.edit !== "boolean") throw new Error("Connector edit must be true or false.");
  if (entry.coordinate !== undefined && typeof entry.coordinate !== "boolean") throw new Error("Connector coordinate must be true or false.");
  return { connector, models, ...(entry.edit === true ? { edit: true } : {}),
    ...(entry.coordinate === false ? { coordinate: false } : {}),
    ...(typeof entry.billing === "string" ? { billing: text(entry.billing, "Connector billing", 32) } : {}) };
}

function parseBudget(value: unknown): RuntimeBudget {
  const entry = record(value, "A usage budget");
  const unit = entry.unit;
  if (unit !== "requests" && unit !== "tokens" && unit !== "usd" && unit !== "hours" && unit !== "credits") {
    throw new Error("A budget unit must be requests, tokens, usd, hours or credits.");
  }
  const period = entry.period;
  if (period !== "day" && period !== "month" && period !== "manual") throw new Error("A budget period must be day, month or manual.");
  return {
    connector: text(entry.connector, "Budget connector", 64),
    model: text(entry.model, "Budget model", 200),
    limit: integer(entry.limit, "Budget limit", 0, 1_000_000_000),
    unit,
    used: integer(entry.used ?? 0, "Budget used", 0, 1_000_000_000),
    since: integer(entry.since, "Budget start", 0, Number.MAX_SAFE_INTEGER),
    period,
    ...(typeof entry.resetsAt === "number" ? { resetsAt: integer(entry.resetsAt, "Budget reset", 0, Number.MAX_SAFE_INTEGER) } : {}),
  };
}

/** A strict parse, so a damaged or future config never widens what the runtime allows. */
export function parseRuntimeConfig(value: unknown): RuntimeConfig {
  const entry = record(value, "The runtime configuration");
  if (entry.schemaVersion !== 1) throw new Error("The runtime configuration schema is not supported by this version.");
  const connectors = entry.connectors;
  if (!Array.isArray(connectors) || connectors.length > MAX_CONNECTORS) throw new Error("Connectors must be a list of at most 40.");
  const parsed = connectors.map(parseConnector);
  const names = new Set<string>();
  for (const connector of parsed) {
    if (names.has(connector.connector)) throw new Error(`${connector.connector} is listed more than once.`);
    names.add(connector.connector);
  }
  const budgets = entry.budgets ?? [];
  if (!Array.isArray(budgets) || budgets.length > MAX_BUDGETS) throw new Error("Budgets must be a list of at most 100.");
  const workerDefaultMode = entry.workerDefaultMode ?? "self";
  if (workerDefaultMode !== "self" && workerDefaultMode !== "delegate") {
    throw new Error("The worker default mode must be self or delegate.");
  }
  return {
    revision: integer(entry.revision, "Configuration revision", 1, Number.MAX_SAFE_INTEGER),
    allowedProjects: stringList(entry.allowedProjects, "Allowed projects", MAX_PROJECTS, 2_000).map((path) => pathText(path, "An allowed project")),
    connectors: parsed,
    ...(typeof entry.managedConnectorRoot === "string" ? { managedConnectorRoot: pathText(entry.managedConnectorRoot, "Managed connector root") } : {}),
    ...(typeof entry.managedOpenCode === "string" ? { managedOpenCode: pathText(entry.managedOpenCode, "Managed OpenCode path") } : {}),
    coordinatorRoutes: stringList(entry.coordinatorRoutes ?? [], "Coordinator routes", MAX_ROUTES, 300),
    workerRoutes: stringList(entry.workerRoutes ?? [], "Worker routes", MAX_ROUTES, 300),
    maxConcurrentAssignments: integer(entry.maxConcurrentAssignments ?? 2, "Concurrency", 1, 16),
    maxAssignmentsPerRun: integer(entry.maxAssignmentsPerRun ?? 12, "Assignments per run", 1, 50),
    maxAttemptsPerAssignment: integer(entry.maxAttemptsPerAssignment ?? 2, "Attempts per assignment", 1, 10),
    leaseMs: integer(entry.leaseMs ?? 120_000, "Lease time", 5_000, 3_600_000),
    externalClaimWindowMs: integer(entry.externalClaimWindowMs ?? 3_000, "External claim window", 0, 60_000),
    workerDefaultMode,
    budgets: budgets.map(parseBudget),
  };
}

export function isModelAllowed(config: RuntimeConfig, connector: string, model: string): boolean {
  return config.connectors.some((entry) => entry.connector === connector && entry.models.includes(model));
}

export function isEditingAllowed(config: RuntimeConfig, connector: string): boolean {
  return config.connectors.some((entry) => entry.connector === connector && entry.edit === true);
}

/** A connector that runs only with edit access cannot plan or review. Absent means it can. */
export function isCoordinationAllowed(config: RuntimeConfig, connector: string): boolean {
  return config.connectors.some((entry) => entry.connector === connector && entry.coordinate !== false);
}

export function parseRouteId(value: string): { connector: string; model: string } | undefined {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return undefined;
  return { connector: value.slice(0, slash), model: value.slice(slash + 1) };
}

/** The first route in saved order that config allows. A caller preference is binding when permitted. */
export function selectConfiguredRoute(
  config: RuntimeConfig,
  routes: readonly string[],
  preference?: string,
): { connector: string; model: string } | undefined {
  if (preference) {
    const parsed = parseRouteId(preference);
    return parsed && isModelAllowed(config, parsed.connector, parsed.model) ? parsed : undefined;
  }
  for (const route of routes) {
    const parsed = parseRouteId(route);
    if (parsed && isModelAllowed(config, parsed.connector, parsed.model)) return parsed;
  }
  return undefined;
}

export interface RuntimePlanAssignment {
  title: string;
  goal: string;
  acceptance: string;
  dependsOn: number[];
  capabilities: AssignmentCapability[];
  connector?: string;
  model?: string;
}

/** One canonical run view shared by the desktop and MCP adapters. */
export interface RuntimeRunView {
  runId: string;
  status: string;
  runUrl: string;
  projectId: string;
  projectPath: string;
  goal: string;
  createdAt: string;
  updatedAt: string;
  reason?: string;
  error?: string;
  waitingReason?: string;
  summary?: string;
  result?: string;
  resultJson?: unknown;
  coordinator?: string;
  coordinatorModel?: string;
  /** The access the caller required: read-only or editing in a worktree. Absent means automatic. */
  access?: RunAccessMode;
  /** The caller's requested coordinator route, when one was given. */
  routeId?: string;
  /** The caller's requested worker route, when one was given. */
  workerRoute?: string;
  /** Set when a run was interrupted or cancelled by a restart, never replayed. */
  recovery?: { state: "interrupted" | "cancelled"; replayed: false; action: string };
  cancelRequested: boolean;
  assignments: Array<{
    id: string;
    title: string;
    status: string;
    capabilities: string[];
    dependsOn: string[];
    connector?: string;
    model?: string;
    result?: string;
    attempts: Array<{
      id: string;
      generation: number;
      status: string;
      workerKind: string;
      workerId: string;
      /** The route this attempt actually ran on, recorded when it was claimed. */
      connector?: string;
      model?: string;
      deadlineAt: string;
      submittedAt?: string;
      outcome?: string;
      worktree?: { id: string; path: string; baseCommit: string };
      result?: string;
    }>;
  }>;
  artifacts: Array<{ id: string; attemptId?: string; kind: string; path?: string; sha256?: string; bytes?: number }>;
  /** Reviewed-apply requests for this run, newest first. */
  applies: RuntimeApplySummary[];
  plan?: { revision: number; summary: string };
  events: Array<{ sequence: number; type: string; at: string; data: Record<string, unknown> }>;
  nextEventCursor: number;
}

export interface RuntimePlan {
  summary: string;
  assignments: RuntimePlanAssignment[];
}

const MAX_PLAN_ASSIGNMENTS = 20;
const MAX_GOAL = 2_000;
const MAX_ACCEPTANCE = 4_000;

/**
 * Coordinator output is untrusted data. The runtime checks every field, every dependency and every
 * connector against saved policy before it stores anything.
 */
export function parsePlan(value: unknown): RuntimePlan {
  const entry = record(value, "A plan");
  const assignments = entry.assignments;
  if (!Array.isArray(assignments) || assignments.length === 0) throw new Error("A plan needs at least one assignment.");
  if (assignments.length > MAX_PLAN_ASSIGNMENTS) throw new Error(`A plan can hold at most ${MAX_PLAN_ASSIGNMENTS} assignments.`);
  const parsed = assignments.map((raw, index): RuntimePlanAssignment => {
    const item = record(raw, `Assignment ${index + 1}`);
    // A coordinator may leave capabilities out or send an empty list. Reading is the safe default.
    const rawCapabilities = item.capabilities === undefined ||
      (Array.isArray(item.capabilities) && item.capabilities.length === 0) ? ["read"]
      : typeof item.capabilities === "string" ? [item.capabilities] : item.capabilities;
    const capabilities = stringList(rawCapabilities, `Capabilities for assignment ${index + 1}`, 2, 8);
    if (capabilities.some((capability) => capability !== "read" && capability !== "edit")) {
      throw new Error("An assignment capability must be read or edit.");
    }
    const dependsOn = item.dependsOn ?? [];
    if (!Array.isArray(dependsOn)) throw new Error("Assignment dependencies must be a list.");
    return {
      title: text(item.title, `Title for assignment ${index + 1}`, 120),
      goal: text(item.goal, `Goal for assignment ${index + 1}`, MAX_GOAL),
      acceptance: text(item.acceptance, `Acceptance for assignment ${index + 1}`, MAX_ACCEPTANCE),
      dependsOn: dependsOn.map((dependency) => {
        if (typeof dependency !== "number" || !Number.isSafeInteger(dependency) || dependency < 0 || dependency >= index) {
          throw new Error("An assignment can depend only on an earlier assignment.");
        }
        return dependency;
      }),
      capabilities: capabilities as AssignmentCapability[],
      ...(typeof item.connector === "string" ? { connector: text(item.connector, "Assignment connector", 64) } : {}),
      ...(typeof item.model === "string" ? { model: text(item.model, "Assignment model", 200) } : {}),
    };
  });
  return { summary: text(entry.summary, "Plan summary", 2_000), assignments: parsed };
}

/** Summary text a coordinator must produce. The prompt asks for one JSON object only. */
export function coordinatorPrompt(input: {
  goal: string;
  /** The caller's full request. It can carry output, format or command rules the goal leaves out. */
  request?: string;
  projectPath: string;
  maxAssignments: number;
  connectors: RuntimeConnector[];
  /** A route the caller requires for every assignment. The coordinator may not replace it. */
  requiredRoute?: { connector: string; model: string };
  /** The access the caller required for the run. The planner must honour it. */
  access?: RunAccessMode;
}): string {
  const required = input.requiredRoute;
  const accessLine = input.access === "edit"
    ? "The caller requires editing work in a Git worktree. At least one assignment must include the edit capability. Use the edit capability for every assignment that changes project files."
    : input.access === "read"
      ? "The caller requires read-only work. Do not use the edit capability in any assignment."
      : "Use the edit capability only when the assignment must change project files.";
  return [
    "You are the Honeycomb coordinator. Make a short plan for the goal below and return only one JSON object.",
    "Honour the original request. Copy any exact output, format or command it requires into an assignment goal so the worker keeps it.",
    "When the request asks for exact text or a short answer, plan one assignment whose goal is that request word for word. Do not plan file inspection or edits for it.",
    'The object is {"summary":"one or two sentences","assignments":[{"title":"short title","goal":"what the worker must do","acceptance":"how the result is checked","dependsOn":[],"capabilities":["read"],"connector":"optional","model":"optional"}]}.',
    "Use the fewest assignments that finish the goal. Dependencies hold earlier assignment indexes. Use only the connectors and models listed.",
    `${accessLine} Do not plan more work than the goal needs.`,
    ...(required ? [`The caller requires the exact route ${required.connector}/${required.model} for every assignment. Set connector and model on every assignment to exactly that route. Do not use another connector or model.`] : []),
    "Do not include credentials, account names or any other fields.",
    `Project: ${input.projectPath}`,
    `Allowed connectors and models: ${JSON.stringify(input.connectors.map(({ connector, models, edit, coordinate }) => ({
      connector, models, edit: edit === true, coordinate: coordinate !== false,
    })))}`,
    `At most ${input.maxAssignments} assignments.`,
    ...(input.request ? [`Original request:\n${input.request}`] : []),
    `Goal:\n${input.goal}`,
  ].join("\n\n");
}

/** Extracts one JSON object from a coordinator reply, including a fenced block. */
export function coordinatorReply(textValue: string): unknown {
  const trimmed = textValue.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)?.[1];
  const candidate = fenced ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("The coordinator did not return a JSON plan.");
  return JSON.parse(candidate.slice(start, end + 1));
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const recordValue = value as Record<string, unknown>;
    return `{${Object.keys(recordValue).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(recordValue[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function inputHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

const RUN_LINK = /^honeycomb:\/\/runs\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/;

export function runUrl(runId: string): string {
  return `honeycomb://runs/${runId}`;
}

/** Only a validated run link can reach the desktop, so a project path or a script never can. */
export function parseRunLink(value: string): string | undefined {
  return RUN_LINK.exec(value)?.[1];
}

/** An empty claim returns at once with the wait a client may use before asking again. */
export function claimRetryAfterMs(config: RuntimeConfig): number {
  return Math.max(1_000, Math.min(config.leaseMs, 15_000));
}

export function sameProject(left: string, right: string): boolean {
  const normalize = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return normalize(left) === normalize(right);
}
