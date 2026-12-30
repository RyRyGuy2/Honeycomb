import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROUTE_PROBLEM_TTL_MS } from "../shared/runtime.js";
import type {
  ApplyStatus, AssignmentCapability, AssignmentStatus, AttemptStatus, RunAccessMode, RunStatus, RuntimePlan, WaitingReason,
  WorkerExecutionMode,
} from "../shared/runtime.js";

/**
 * One SQLite database is the authority for accepted work. Every state change that a caller can
 * observe happens in a transaction, and an acknowledgement is sent only after its commit.
 * Large artifacts stay on disk; rows keep durable references only.
 */

export interface RunRecord {
  id: string;
  ownerId: string;
  projectId: string;
  projectPath: string;
  goal: string;
  prompt: string;
  requestId: string;
  inputHash: string;
  configRevision: number;
  routeId?: string;
  workerRoute?: string;
  coordinator?: string;
  coordinatorModel?: string;
  access?: RunAccessMode;
  status: RunStatus;
  waitingReason?: WaitingReason;
  reason?: string;
  summary?: string;
  result?: string;
  resultJson?: unknown;
  error?: string;
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
}

/** Maximum activity rows kept per runtime run; the oldest rows are dropped with one marker. */
export const MAX_STORED_ACTIVITY = 60;

export interface RunEventRecord {
  runId: string;
  sequence: number;
  type: string;
  at: string;
  data: Record<string, unknown>;
}

export interface AssignmentRecord {
  id: string;
  runId: string;
  planRevision: number;
  seq: number;
  title: string;
  goal: string;
  acceptance: string;
  dependsOn: string[];
  capabilities: AssignmentCapability[];
  connector?: string;
  model?: string;
  status: AssignmentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AttemptRecord {
  id: string;
  assignmentId: string;
  runId: string;
  workerId: string;
  workerKind: "native" | "external";
  generation: number;
  /** The route this attempt ran on. The assignment route can change on a later attempt. */
  connector?: string;
  model?: string;
  status: AttemptStatus;
  worktreeId?: string;
  worktreePath?: string;
  baseCommit?: string;
  startedAt: string;
  deadlineAt: string;
  lastSeenAt: string;
  submittedAt?: string;
  outcome?: string;
  result?: string;
  evidence?: string;
  usage?: Record<string, unknown>;
}

export interface AttemptUsage {
  model?: string;
  account?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  source?: string;
}

export interface ApplyRequestRecord {
  id: string;
  runId: string;
  attemptId: string;
  worktreeId: string;
  ownerId: string;
  status: ApplyStatus;
  token: string;
  branch: string;
  targetCommit: string;
  patch?: string;
  patchTruncated: boolean;
  requestedAt: string;
  decidedAt?: string;
  commit?: string;
  reason?: string;
  updatedAt: string;
}

export interface WorkerRecord {
  id: string;
  ownerId: string;
  name: string;
  kind: "native" | "external";
  capabilities: AssignmentCapability[];
  projectIds: string[];
  /** Worker-level default for work_as_worker; absent means use the app default. */
  defaultMode?: WorkerExecutionMode;
  /** Worker-level exact route for delegated work; absent means use the assignment route. */
  defaultRoute?: string;
  createdAt: string;
  lastSeenAt: string;
  revoked: boolean;
}

export interface CredentialRecord {
  ownerId: string;
  role: "owner" | "worker";
  workerId?: string;
}

export interface ArtifactRecord {
  id: string;
  runId: string;
  attemptId?: string;
  kind: string;
  path?: string;
  sha256?: string;
  bytes?: number;
  createdAt: string;
}

export interface NewRun {
  id: string;
  ownerId: string;
  projectId: string;
  projectPath: string;
  goal: string;
  prompt: string;
  requestId: string;
  inputHash: string;
  configRevision: number;
  routeId?: string;
  workerRoute?: string;
  coordinator?: string;
  coordinatorModel?: string;
  access?: RunAccessMode;
}

export interface RouteProblem {
  connector: string;
  status: "auth-required";
  detail: string;
  action?: string;
  observedAt: string;
}

export interface ClaimRequest {
  ownerId: string;
  workerId: string;
  workerKind: "native" | "external";
  projectId?: string;
  leaseMs: number;
  runId?: string;
  assignmentId?: string;
  /** Extra per-assignment filter, used for delegated route policy and budget checks. */
  eligible?: (assignment: AssignmentRecord) => boolean;
  /** Route override for a delegated attempt. Also updates the assignment's saved route. */
  route?: { connector: string; model: string };
}

export interface ClaimResult {
  attempt: AttemptRecord;
  assignment: AssignmentRecord;
  leaseToken: string;
  /** Results of accepted dependencies, so a worker starts from durable evidence. */
  dependencyResults: Array<{ assignmentId: string; title: string; result: string }>;
}

export interface SubmitInput {
  attemptId: string;
  leaseToken: string;
  generation: number;
  outcome: "completed" | "failed" | "released";
  summary: string;
  result?: string;
  evidence?: string;
  usage?: AttemptUsage;
  artifacts?: Array<{ kind: string; path?: string; sha256?: string; bytes?: number }>;
  workerObserved?: string;
}

export type SubmitResult =
  | { status: "accepted"; attempt: AttemptRecord; assignment: AssignmentRecord; alreadyAccepted: boolean }
  | { status: "failed"; attempt: AttemptRecord; assignment: AssignmentRecord }
  | { status: "released"; attempt: AttemptRecord; assignment: AssignmentRecord }
  | { status: "stale"; attempt: AttemptRecord; reason: string };

export class RuntimeConflictError extends Error {
  readonly code = "conflict";
}

export class RuntimeStaleError extends Error {
  readonly code = "stale";
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  project_path TEXT NOT NULL,
  goal TEXT NOT NULL,
  prompt TEXT NOT NULL,
  request_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  config_revision INTEGER NOT NULL,
  route_id TEXT,
  worker_route TEXT,
  coordinator TEXT,
  coordinator_model TEXT,
  access TEXT,
  status TEXT NOT NULL,
  waiting_reason TEXT,
  reason TEXT,
  summary TEXT,
  result TEXT,
  result_json TEXT,
  error TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE (owner_id, request_id)
);
CREATE INDEX IF NOT EXISTS runs_latest ON runs (owner_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  at TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);
CREATE TABLE IF NOT EXISTS plans (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  plan TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, revision)
);
CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  plan_revision INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  acceptance TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  capabilities TEXT NOT NULL,
  connector TEXT,
  model TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS assignments_run ON assignments (run_id, seq);
CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  worker_kind TEXT NOT NULL,
  generation INTEGER NOT NULL,
  connector TEXT,
  model TEXT,
  lease_token_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  worktree_id TEXT,
  worktree_path TEXT,
  base_commit TEXT,
  started_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  submitted_at TEXT,
  outcome TEXT,
  result TEXT,
  evidence TEXT,
  usage TEXT,
  UNIQUE (assignment_id, generation)
);
CREATE INDEX IF NOT EXISTS attempts_run ON attempts (run_id);
CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  capabilities TEXT NOT NULL,
  project_ids TEXT NOT NULL,
  default_mode TEXT,
  default_route TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS credentials (
  token_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  role TEXT NOT NULL,
  worker_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  attempt_id TEXT,
  kind TEXT NOT NULL,
  path TEXT,
  sha256 TEXT,
  bytes INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS apply_requests (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  status TEXT NOT NULL,
  token TEXT NOT NULL,
  branch TEXT NOT NULL,
  target_commit TEXT NOT NULL,
  patch TEXT,
  patch_truncated INTEGER NOT NULL DEFAULT 0,
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  commit_hash TEXT,
  reason TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS apply_requests_run ON apply_requests (run_id, requested_at DESC);
CREATE TABLE IF NOT EXISTS route_health (
  connector TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  detail TEXT NOT NULL,
  action TEXT,
  observed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;


function parseJson(value: unknown, fallback: unknown): unknown {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function newToken(): string {
  return randomBytes(32).toString("hex");
}

export function newId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

export function constantTokenMatch(token: string, storedHashHex: string): boolean {
  const candidate = Buffer.from(tokenHash(token));
  const stored = Buffer.from(storedHashHex);
  return candidate.length === stored.length && candidate.equals(stored);
}

export class RuntimeStore {
  readonly database: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.database = new DatabaseSync(file);
    this.database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.database.exec(SCHEMA);
    this.database.exec("PRAGMA user_version = 1;");
    this.migrate();
  }

  /** Additive columns for databases created before route evidence was recorded. */
  private migrate(): void {
    const columns = (table: string) => new Set(this.database.prepare(`PRAGMA table_info(${table})`).all()
      .map((row) => String((row as Record<string, unknown>).name)));
    const runs = columns("runs");
    if (!runs.has("worker_route")) this.database.exec("ALTER TABLE runs ADD COLUMN worker_route TEXT");
    if (!runs.has("access")) this.database.exec("ALTER TABLE runs ADD COLUMN access TEXT");
    const attempts = columns("attempts");
    if (!attempts.has("connector")) this.database.exec("ALTER TABLE attempts ADD COLUMN connector TEXT");
    if (!attempts.has("model")) this.database.exec("ALTER TABLE attempts ADD COLUMN model TEXT");
    const workers = columns("workers");
    if (!workers.has("default_mode")) this.database.exec("ALTER TABLE workers ADD COLUMN default_mode TEXT");
    if (!workers.has("default_route")) this.database.exec("ALTER TABLE workers ADD COLUMN default_route TEXT");
  }

  close(): void {
    this.database.close();
  }

  transaction<T>(work: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* The rollback can fail only after a failed commit. */ }
      throw error;
    }
  }

  private runRow(row: Record<string, unknown> | undefined): RunRecord | undefined {
    if (!row) return undefined;
    return {
      id: String(row.id),
      ownerId: String(row.owner_id),
      projectId: String(row.project_id),
      projectPath: String(row.project_path),
      goal: String(row.goal),
      prompt: String(row.prompt),
      requestId: String(row.request_id),
      inputHash: String(row.input_hash),
      configRevision: Number(row.config_revision),
      ...(text(row.route_id) ? { routeId: String(row.route_id) } : {}),
      ...(text(row.worker_route) ? { workerRoute: String(row.worker_route) } : {}),
      ...(text(row.coordinator) ? { coordinator: String(row.coordinator) } : {}),
      ...(text(row.coordinator_model) ? { coordinatorModel: String(row.coordinator_model) } : {}),
      ...(text(row.access) === "read" || text(row.access) === "edit" ? { access: String(row.access) as RunAccessMode } : {}),
      status: String(row.status) as RunStatus,
      ...(text(row.waiting_reason) ? { waitingReason: String(row.waiting_reason) as WaitingReason } : {}),
      ...(text(row.reason) ? { reason: String(row.reason) } : {}),
      ...(text(row.summary) ? { summary: String(row.summary) } : {}),
      ...(text(row.result) ? { result: String(row.result) } : {}),
      ...(row.result_json === null || row.result_json === undefined ? {} : { resultJson: parseJson(row.result_json, undefined) }),
      ...(text(row.error) ? { error: String(row.error) } : {}),
      cancelRequested: Number(row.cancel_requested) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      ...(text(row.started_at) ? { startedAt: String(row.started_at) } : {}),
      ...(text(row.finished_at) ? { finishedAt: String(row.finished_at) } : {}),
    };
  }

  private assignmentRow(row: Record<string, unknown> | undefined): AssignmentRecord | undefined {
    if (!row) return undefined;
    return {
      id: String(row.id),
      runId: String(row.run_id),
      planRevision: Number(row.plan_revision),
      seq: Number(row.seq),
      title: String(row.title),
      goal: String(row.goal),
      acceptance: String(row.acceptance),
      dependsOn: parseJson(row.depends_on, []) as string[],
      capabilities: parseJson(row.capabilities, ["read"]) as AssignmentCapability[],
      ...(text(row.connector) ? { connector: String(row.connector) } : {}),
      ...(text(row.model) ? { model: String(row.model) } : {}),
      status: String(row.status) as AssignmentStatus,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private attemptRow(row: Record<string, unknown> | undefined): AttemptRecord | undefined {
    if (!row) return undefined;
    return {
      id: String(row.id),
      assignmentId: String(row.assignment_id),
      runId: String(row.run_id),
      workerId: String(row.worker_id),
      workerKind: String(row.worker_kind) as "native" | "external",
      generation: Number(row.generation),
      ...(text(row.connector) ? { connector: String(row.connector) } : {}),
      ...(text(row.model) ? { model: String(row.model) } : {}),
      status: String(row.status) as AttemptStatus,
      ...(text(row.worktree_id) ? { worktreeId: String(row.worktree_id) } : {}),
      ...(text(row.worktree_path) ? { worktreePath: String(row.worktree_path) } : {}),
      ...(text(row.base_commit) ? { baseCommit: String(row.base_commit) } : {}),
      startedAt: String(row.started_at),
      deadlineAt: String(row.deadline_at),
      lastSeenAt: String(row.last_seen_at),
      ...(text(row.submitted_at) ? { submittedAt: String(row.submitted_at) } : {}),
      ...(text(row.outcome) ? { outcome: String(row.outcome) } : {}),
      ...(text(row.result) ? { result: String(row.result) } : {}),
      ...(text(row.evidence) ? { evidence: String(row.evidence) } : {}),
      ...(row.usage === null || row.usage === undefined ? {} : { usage: parseJson(row.usage, {}) as Record<string, unknown> }),
    };
  }

  createRun(input: NewRun): { run: RunRecord; created: boolean } {
    return this.transaction(() => {
      const existing = this.database.prepare("SELECT * FROM runs WHERE owner_id = ? AND request_id = ?").get(input.ownerId, input.requestId);
      const found = this.runRow(existing ?? undefined);
      if (found) {
        if (found.inputHash !== input.inputHash) {
          throw new RuntimeConflictError("This request ID was used for different input. Use a new request ID.");
        }
        return { run: found, created: false };
      }
      const at = new Date().toISOString();
      this.database.prepare(`INSERT INTO runs
        (id, owner_id, project_id, project_path, goal, prompt, request_id, input_hash, config_revision,
         route_id, worker_route, coordinator, coordinator_model, access, status, created_at, updated_at, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`).run(
        input.id, input.ownerId, input.projectId, input.projectPath, input.goal, input.prompt, input.requestId,
        input.inputHash, input.configRevision, input.routeId ?? null, input.workerRoute ?? null,
        input.coordinator ?? null, input.coordinatorModel ?? null, input.access ?? null, at, at, at,
      );
      this.insertEvent(input.id, "accepted", { text: "Honeycomb accepted this run.", projectId: input.projectId });
      this.insertEvent(input.id, "queued", { text: "The run is queued for planning." });
      const created = this.runRow(this.database.prepare("SELECT * FROM runs WHERE id = ?").get(input.id) ?? undefined);
      if (!created) throw new Error("The run was not stored.");
      return { run: created, created: true };
    });
  }

  run(id: string): RunRecord | undefined {
    return this.runRow(this.database.prepare("SELECT * FROM runs WHERE id = ?").get(id) ?? undefined);
  }

  runForOwner(ownerId: string, id: string): RunRecord | undefined {
    const row = this.database.prepare("SELECT * FROM runs WHERE id = ? AND owner_id = ?").get(id, ownerId);
    return this.runRow(row ?? undefined);
  }

  runByRequest(ownerId: string, requestId: string): RunRecord | undefined {
    return this.runRow(this.database.prepare("SELECT * FROM runs WHERE owner_id = ? AND request_id = ?")
      .get(ownerId, requestId) ?? undefined);
  }

  latestRun(ownerId: string, projectId?: string): RunRecord | undefined {
    const row = projectId
      ? this.database.prepare("SELECT * FROM runs WHERE owner_id = ? AND project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(ownerId, projectId)
      : this.database.prepare("SELECT * FROM runs WHERE owner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(ownerId);
    return this.runRow(row ?? undefined);
  }

  setRunStatus(id: string, status: RunStatus): RunRecord {
    return this.updateRun(id, { status });
  }

  listRuns(ownerId: string, limit = 20, projectId?: string): RunRecord[] {
    const rows = projectId
      ? this.database.prepare("SELECT * FROM runs WHERE owner_id = ? AND project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(ownerId, projectId, limit)
      : this.database.prepare("SELECT * FROM runs WHERE owner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(ownerId, limit);
    return rows.flatMap((row) => {
      const parsed = this.runRow(row as Record<string, unknown>);
      return parsed ? [parsed] : [];
    });
  }

  updateRun(id: string, patch: Partial<Pick<RunRecord,
    "status" | "waitingReason" | "reason" | "summary" | "result" | "resultJson" | "error" | "cancelRequested"
    | "startedAt" | "finishedAt" | "coordinator" | "coordinatorModel" | "routeId" | "workerRoute">>): RunRecord {
    const columns: string[] = [];
    const values: Array<string | number | null> = [];
    const mapping: Record<string, string> = {
      status: "status", waitingReason: "waiting_reason", reason: "reason", summary: "summary", result: "result",
      resultJson: "result_json", error: "error", cancelRequested: "cancel_requested", startedAt: "started_at",
      finishedAt: "finished_at", coordinator: "coordinator", coordinatorModel: "coordinator_model", routeId: "route_id",
      workerRoute: "worker_route",
    };
    for (const [key, column] of Object.entries(mapping)) {
      if (!Object.hasOwn(patch, key)) continue;
      const value = (patch as Record<string, unknown>)[key];
      columns.push(`${column} = ?`);
      values.push(value === undefined || value === null ? null
        : typeof value === "boolean" ? (value ? 1 : 0)
          : typeof value === "object" ? JSON.stringify(value) : value as string | number);
    }
    columns.push("updated_at = ?");
    values.push(new Date().toISOString());
    values.push(id);
    this.database.prepare(`UPDATE runs SET ${columns.join(", ")} WHERE id = ?`).run(...values);
    const run = this.run(id);
    if (!run) throw new Error("The run was not found.");
    return run;
  }

  insertEvent(runId: string, type: string, data: Record<string, unknown>): RunEventRecord {
    const at = new Date().toISOString();
    const row = this.database.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM run_events WHERE run_id = ?").get(runId);
    const sequence = Number((row as Record<string, unknown> | undefined)?.next ?? 1);
    this.database.prepare("INSERT INTO run_events (run_id, seq, type, at, data) VALUES (?, ?, ?, ?, ?)")
      .run(runId, sequence, type, at, JSON.stringify(data));
    this.database.prepare("UPDATE runs SET updated_at = ? WHERE id = ?").run(at, runId);
    return { runId, sequence, type, at, data };
  }

  /**
   * Stores one bounded live-activity row. When the per-run cap is reached, the oldest activity is
   * dropped and a single truncation marker is recorded so the view can say older rows are gone.
   */
  insertActivity(runId: string, data: Record<string, unknown>, limit = MAX_STORED_ACTIVITY): RunEventRecord {
    return this.transaction(() => {
      const row = this.database.prepare("SELECT COUNT(*) AS count FROM run_events WHERE run_id = ? AND type = 'activity'")
        .get(runId) as Record<string, unknown> | undefined;
      const count = Number(row?.count ?? 0);
      const capped = Math.min(Math.max(limit, 1), MAX_STORED_ACTIVITY);
      if (count >= capped) {
        const marker = this.database.prepare("SELECT 1 AS found FROM run_events WHERE run_id = ? AND type = 'activity-truncated' LIMIT 1")
          .get(runId);
        if (!marker) {
          this.insertEvent(runId, "activity-truncated", {
            text: `Older connector activity was dropped. Honeycomb keeps the newest ${capped} activity entries for this run.`,
            limit: capped,
          });
        }
        const excess = count - capped + 1;
        const oldest = this.database.prepare("SELECT seq FROM run_events WHERE run_id = ? AND type = 'activity' ORDER BY seq ASC LIMIT ?")
          .all(runId, excess) as Array<{ seq: number }>;
        const remove = this.database.prepare("DELETE FROM run_events WHERE run_id = ? AND seq = ?");
        for (const entry of oldest) remove.run(runId, entry.seq);
      }
      return this.insertEvent(runId, "activity", data);
    });
  }

  activityCount(runId: string): number {
    const row = this.database.prepare("SELECT COUNT(*) AS count FROM run_events WHERE run_id = ? AND type = 'activity'")
      .get(runId) as Record<string, unknown> | undefined;
    return Number(row?.count ?? 0);
  }

  events(runId: string, after = 0, limit = 100): RunEventRecord[] {
    const rows = this.database.prepare("SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(runId, after, Math.min(Math.max(limit, 1), 500));
    return rows.map((raw) => {
      const row = raw as Record<string, unknown>;
      return { runId: String(row.run_id), sequence: Number(row.seq), type: String(row.type),
        at: String(row.at), data: parseJson(row.data, {}) as Record<string, unknown> };
    });
  }

  savePlan(runId: string, revision: number, plan: RuntimePlan): void {
    this.database.prepare("INSERT INTO plans (run_id, revision, plan, created_at) VALUES (?, ?, ?, ?)")
      .run(runId, revision, JSON.stringify(plan), new Date().toISOString());
  }

  latestPlan(runId: string): { revision: number; plan: RuntimePlan } | undefined {
    const row = this.database.prepare("SELECT * FROM plans WHERE run_id = ? ORDER BY revision DESC LIMIT 1").get(runId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return { revision: Number(row.revision), plan: parseJson(row.plan, {}) as RuntimePlan };
  }

  /** Stores one validated plan and its assignments, with stable dependency IDs, in one commit. */
  storePlan(runId: string, revision: number, plan: RuntimePlan,
    resolveRoute: (connector?: string, model?: string) => { connector: string; model: string } | undefined): AssignmentRecord[] {
    return this.transaction(() => {
      this.savePlan(runId, revision, plan);
      const ids = plan.assignments.map(() => newId("assignment"));
      const at = new Date().toISOString();
      const insert = this.database.prepare(`INSERT INTO assignments
        (id, run_id, plan_revision, seq, title, goal, acceptance, depends_on, capabilities, connector, model, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`);
      plan.assignments.forEach((assignment, index) => {
        const route = resolveRoute(assignment.connector, assignment.model);
        const dependsOn = [...new Set(assignment.dependsOn.map((dependency) => ids[dependency]!))];
        insert.run(ids[index]!, runId, revision, index + 1, assignment.title, assignment.goal, assignment.acceptance,
          JSON.stringify(dependsOn), JSON.stringify(assignment.capabilities), route?.connector ?? null, route?.model ?? null, at, at);
      });
      return this.assignments(runId);
    });
  }

  assignments(runId: string): AssignmentRecord[] {
    return this.database.prepare("SELECT * FROM assignments WHERE run_id = ? ORDER BY seq").all(runId).flatMap((row) => {
      const parsed = this.assignmentRow(row as Record<string, unknown>);
      return parsed ? [parsed] : [];
    });
  }

  assignment(id: string): AssignmentRecord | undefined {
    return this.assignmentRow(this.database.prepare("SELECT * FROM assignments WHERE id = ?").get(id) ?? undefined);
  }

  attemptsForAssignment(assignmentId: string): AttemptRecord[] {
    return this.database.prepare("SELECT * FROM attempts WHERE assignment_id = ? ORDER BY generation").all(assignmentId).flatMap((row) => {
      const parsed = this.attemptRow(row as Record<string, unknown>);
      return parsed ? [parsed] : [];
    });
  }

  attemptsForRun(runId: string): AttemptRecord[] {
    return this.database.prepare("SELECT * FROM attempts WHERE run_id = ? ORDER BY started_at").all(runId).flatMap((row) => {
      const parsed = this.attemptRow(row as Record<string, unknown>);
      return parsed ? [parsed] : [];
    });
  }

  attempt(id: string): AttemptRecord | undefined {
    return this.attemptRow(this.database.prepare("SELECT * FROM attempts WHERE id = ?").get(id) ?? undefined);
  }

  /** Counts attempts for a connector and model since a time, for request budgets. */
  attemptsSince(connector: string, model: string, sinceMs: number): number {
    const row = this.database.prepare(`SELECT COUNT(*) AS count FROM attempts a
      JOIN assignments s ON s.id = a.assignment_id
      WHERE s.connector = ? AND s.model = ? AND a.started_at >= ?`).get(connector, model, new Date(sinceMs).toISOString());
    return Number((row as Record<string, unknown> | undefined)?.count ?? 0);
  }

  /** Atomically moves one eligible assignment to leased, or returns nothing. */
  claim(request: ClaimRequest): ClaimResult | undefined {
    return this.transaction(() => {
      const worker = this.worker(request.workerId);
      if (!worker || worker.ownerId !== request.ownerId || worker.revoked) throw new Error("The worker is not registered.");
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const candidates = this.database.prepare(`SELECT s.*, r.owner_id, r.project_id, r.goal AS run_goal
        FROM assignments s JOIN runs r ON r.id = s.run_id
        WHERE s.status = 'ready' AND r.owner_id = ? AND r.status IN ('running', 'waiting')
          ${request.runId ? "AND s.run_id = ?" : ""}
          ${request.assignmentId ? "AND s.id = ?" : ""}
        ORDER BY s.run_id, s.seq`).all(...[
        request.ownerId,
        ...(request.runId ? [request.runId] : []),
        ...(request.assignmentId ? [request.assignmentId] : []),
      ]);
      for (const raw of candidates) {
        const row = raw as Record<string, unknown>;
        const assignment = this.assignmentRow(row);
        if (!assignment) continue;
        const run = this.run(assignment.runId);
        if (!run) continue;
        if (request.projectId && run.projectId !== request.projectId) continue;
        if (!assignment.capabilities.every((capability) => worker.capabilities.includes(capability))) continue;
        const dependencies = this.dependenciesAccepted(assignment);
        if (!dependencies) continue;
        if (request.eligible && !request.eligible(assignment)) continue;
        const route = request.route ?? (assignment.connector && assignment.model
          ? { connector: assignment.connector, model: assignment.model } : undefined);
        const attempt = this.insertAttempt(assignment, request.workerKind, worker.id, nowIso, now + request.leaseMs, route);
        this.database.prepare("UPDATE assignments SET status = 'leased', updated_at = ? WHERE id = ?").run(nowIso, assignment.id);
        if (request.route) {
          this.database.prepare("UPDATE assignments SET connector = ?, model = ?, updated_at = ? WHERE id = ?")
            .run(request.route.connector, request.route.model, nowIso, assignment.id);
        }
        this.database.prepare("UPDATE workers SET last_seen_at = ? WHERE id = ?").run(nowIso, worker.id);
        return {
          attempt,
          assignment: this.assignment(assignment.id)!,
          leaseToken: attempt.leaseToken,
          dependencyResults: this.dependencyResults(assignment),
        };
      }
      return undefined;
    }) as ClaimResult | undefined;
  }

  /** Claims one named assignment for a native executor. Policy checks already happened. */
  claimNative(assignmentId: string, workerId: string, leaseMs: number): ClaimResult {
    const result = this.transaction(() => {
      const assignment = this.assignment(assignmentId);
      if (!assignment) throw new Error("The assignment was not found.");
      if (assignment.status !== "ready") throw new Error("The assignment is not ready.");
      if (!this.dependenciesAccepted(assignment)) throw new Error("A dependency is not accepted.");
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const attempt = this.insertAttempt(assignment, "native", workerId, nowIso, now + leaseMs);
      this.database.prepare("UPDATE assignments SET status = 'leased', updated_at = ? WHERE id = ?").run(nowIso, assignment.id);
      return { attempt, assignment: this.assignment(assignment.id)!, leaseToken: attempt.leaseToken,
        dependencyResults: this.dependencyResults(assignment) };
    });
    return result as ClaimResult;
  }

  private dependenciesAccepted(assignment: AssignmentRecord): boolean {
    for (const dependency of assignment.dependsOn) {
      if (this.assignment(dependency)?.status !== "accepted") return false;
    }
    return true;
  }

  private dependencyResults(assignment: AssignmentRecord): Array<{ assignmentId: string; title: string; result: string }> {
    return assignment.dependsOn.flatMap((dependency) => {
      const record = this.assignment(dependency);
      if (!record) return [];
      const attempt = this.attemptsForAssignment(record.id).filter((entry) => entry.status === "accepted").at(-1);
      return [{ assignmentId: record.id, title: record.title, result: attempt?.result ?? "" }];
    });
  }

  private insertAttempt(assignment: AssignmentRecord, kind: "native" | "external", workerId: string,
    startedAt: string, deadline: number, route?: { connector: string; model: string }): AttemptRecord & { leaseToken: string } {
    const generationRow = this.database.prepare("SELECT COALESCE(MAX(generation), 0) + 1 AS next FROM attempts WHERE assignment_id = ?")
      .get(assignment.id) as Record<string, unknown> | undefined;
    const generation = Number(generationRow?.next ?? 1);
    const leaseToken = newToken();
    const id = newId("attempt");
    this.database.prepare(`INSERT INTO attempts
      (id, assignment_id, run_id, worker_id, worker_kind, generation, connector, model, lease_token_hash, status, worktree_id,
       worktree_path, base_commit, started_at, deadline_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'leased', ?, ?, ?, ?, ?, ?)`).run(
      id, assignment.id, assignment.runId, workerId, kind, generation, route?.connector ?? assignment.connector ?? null,
      route?.model ?? assignment.model ?? null, tokenHash(leaseToken), null, null, null,
      startedAt, new Date(deadline).toISOString(), startedAt,
    );
    const attempt = this.attempt(id)!;
    return { ...attempt, leaseToken };
  }

  setAttemptWorktree(attemptId: string, worktree: { id: string; path: string; baseCommit: string }): void {
    this.database.prepare("UPDATE attempts SET worktree_id = ?, worktree_path = ?, base_commit = ? WHERE id = ?")
      .run(worktree.id, worktree.path, worktree.baseCommit, attemptId);
  }

  setAssignmentRoute(assignmentId: string, connector: string, model: string): void {
    this.database.prepare("UPDATE assignments SET connector = ?, model = ?, updated_at = ? WHERE id = ?")
      .run(connector, model, new Date().toISOString(), assignmentId);
  }

  /** A failed or expired assignment returns to the queue; every earlier attempt is kept. */
  reassign(assignmentId: string, reason: string): AssignmentRecord {
    return this.transaction(() => {
      const assignment = this.assignment(assignmentId);
      if (!assignment) throw new Error("The assignment was not found.");
      if (assignment.status === "accepted") throw new Error("The assignment was already accepted.");
      const at = new Date().toISOString();
      this.database.prepare("UPDATE assignments SET status = 'ready', updated_at = ? WHERE id = ?").run(at, assignmentId);
      this.insertEvent(assignment.runId, "reassigned", { assignmentId, text: reason });
      return this.assignment(assignmentId)!;
    });
  }

  /** Cancels every assignment and leased attempt that is not accepted yet. */
  cancelOpenWork(runId: string): void {
    this.transaction(() => {
      const at = new Date().toISOString();
      this.database.prepare("UPDATE assignments SET status = 'cancelled', updated_at = ? WHERE run_id = ? AND status NOT IN ('accepted', 'cancelled')")
        .run(at, runId);
      this.database.prepare("UPDATE attempts SET status = 'cancelled' WHERE run_id = ? AND status = 'leased'").run(runId);
    });
  }

  /** Latest run the worker holds an attempt for; a scoped credential cannot read a wider history. */
  latestWorkerRun(workerId: string): RunRecord | undefined {
    const row = this.database.prepare(`SELECT r.* FROM runs r
      WHERE EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = r.id AND a.worker_id = ?)
      ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`).get(workerId);
    return this.runRow(row ?? undefined);
  }

  workerOwnsRun(workerId: string, runId: string): boolean {
    const row = this.database.prepare("SELECT 1 AS found FROM attempts WHERE run_id = ? AND worker_id = ? LIMIT 1")
      .get(runId, workerId);
    return Boolean(row);
  }

  activeLeaseCount(runId: string): number {
    const row = this.database.prepare("SELECT COUNT(*) AS count FROM attempts WHERE run_id = ? AND status = 'leased' AND deadline_at > ?")
      .get(runId, new Date().toISOString());
    return Number((row as Record<string, unknown> | undefined)?.count ?? 0);
  }

  expireLeases(): number {
    const now = new Date().toISOString();
    const expired = this.database.prepare("UPDATE attempts SET status = 'expired' WHERE status = 'leased' AND deadline_at < ?").run(now);
    if (Number(expired.changes) === 0) return 0;
    this.database.prepare(`UPDATE assignments SET status = 'expired', updated_at = ?
      WHERE status = 'leased' AND id IN (SELECT assignment_id FROM attempts WHERE status = 'expired')`).run(now);
    return Number(expired.changes);
  }

  renew(attemptId: string, leaseToken: string, generation: number, leaseMs: number): AttemptRecord {
    const attempt = this.attempt(attemptId);
    if (!attempt) throw new Error("The attempt was not found.");
    if (!constantTokenMatch(leaseToken, this.attemptTokenHash(attemptId))) {
      throw new RuntimeStaleError("This lease token is not current.");
    }
    if (attempt.generation !== generation) throw new RuntimeStaleError("This lease generation is out of date.");
    if (attempt.status !== "leased") throw new RuntimeStaleError("The attempt is no longer leased.");
    const now = Date.now();
    this.database.prepare("UPDATE attempts SET deadline_at = ?, last_seen_at = ? WHERE id = ?")
      .run(new Date(now + leaseMs).toISOString(), new Date(now).toISOString(), attemptId);
    return this.attempt(attemptId)!;
  }

  attemptTokenHash(attemptId: string): string {
    const row = this.database.prepare("SELECT lease_token_hash FROM attempts WHERE id = ?").get(attemptId) as Record<string, unknown> | undefined;
    return typeof row?.lease_token_hash === "string" ? row.lease_token_hash : "";
  }

  /**
   * Fences a submission by attempt identity and lease generation. A late result is kept as an
   * artifact but is never accepted as the current result.
   */
  submit(input: SubmitInput): SubmitResult {
    return this.transaction(() => {
      const attempt = this.attempt(input.attemptId);
      if (!attempt) throw new Error("The attempt was not found.");
      const currentHash = this.attemptTokenHash(attempt.id);
      if (!constantTokenMatch(input.leaseToken, currentHash)) throw new RuntimeStaleError("This lease token is not current.");
      const assignment = this.assignment(attempt.assignmentId);
      if (!assignment) throw new Error("The assignment was not found.");
      if (attempt.status === "accepted" || assignment.status === "accepted") {
        return { status: "accepted", attempt, assignment, alreadyAccepted: true };
      }
      if (attempt.generation !== input.generation) throw new RuntimeStaleError("This lease generation is out of date.");
      const nowIso = new Date().toISOString();
      const expired = Date.parse(attempt.deadlineAt) < Date.now();
      if (attempt.status !== "leased" || expired) {
        if (attempt.status === "leased" && expired) {
          this.database.prepare("UPDATE attempts SET status = 'expired', submitted_at = ?, outcome = ?, result = ?, evidence = ?, usage = ? WHERE id = ?")
            .run(nowIso, "late", input.result ?? null, input.evidence ?? null, JSON.stringify(input.usage ?? {}), attempt.id);
          this.database.prepare("UPDATE assignments SET status = 'expired', updated_at = ? WHERE id = ?").run(nowIso, assignment.id);
        } else {
          this.database.prepare("UPDATE attempts SET result = COALESCE(result, ?), evidence = COALESCE(evidence, ?) WHERE id = ?")
            .run(input.result ?? null, input.evidence ?? null, attempt.id);
        }
        this.storeArtifacts(attempt.runId, attempt.id, input.artifacts);
        this.insertEvent(attempt.runId, "stale-submission", {
          attemptId: attempt.id, assignmentId: assignment.id, generation: input.generation,
          text: "A submission arrived after its lease ended. Its saved work is kept and was not accepted.",
        });
        return { status: "stale", attempt: this.attempt(attempt.id)!, reason: expired
          ? "The lease expired before this submission. The saved result is kept as a recoverable artifact."
          : "The attempt is no longer the current attempt." };
      }
      const usage = { ...input.usage, ...(input.workerObserved ? { observed: input.workerObserved } : {}) };
      this.storeArtifacts(attempt.runId, attempt.id, input.artifacts);
      if (input.outcome === "released") {
        this.database.prepare("UPDATE attempts SET status = 'failed', submitted_at = ?, outcome = 'released', result = ?, evidence = ?, usage = ? WHERE id = ?")
          .run(nowIso, input.result ?? null, input.evidence ?? null, JSON.stringify(usage), attempt.id);
        this.database.prepare("UPDATE assignments SET status = 'ready', updated_at = ? WHERE id = ?").run(nowIso, assignment.id);
        this.insertEvent(attempt.runId, "released", { attemptId: attempt.id, assignmentId: assignment.id, text: input.summary });
        return { status: "released", attempt: this.attempt(attempt.id)!, assignment: this.assignment(assignment.id)! };
      }
      if (input.outcome === "failed") {
        this.database.prepare("UPDATE attempts SET status = 'failed', submitted_at = ?, outcome = 'failed', result = ?, evidence = ?, usage = ? WHERE id = ?")
          .run(nowIso, input.result ?? null, input.evidence ?? null, JSON.stringify(usage), attempt.id);
        this.database.prepare("UPDATE assignments SET status = 'failed', updated_at = ? WHERE id = ?").run(nowIso, assignment.id);
        this.insertEvent(attempt.runId, "attempt-failed", { attemptId: attempt.id, assignmentId: assignment.id,
          text: input.summary || "The worker reported a failure." });
        return { status: "failed", attempt: this.attempt(attempt.id)!, assignment: this.assignment(assignment.id)! };
      }
      this.database.prepare("UPDATE attempts SET status = 'accepted', submitted_at = ?, outcome = 'completed', result = ?, evidence = ?, usage = ? WHERE id = ?")
        .run(nowIso, input.result ?? null, input.evidence ?? null, JSON.stringify(usage), attempt.id);
      this.database.prepare("UPDATE assignments SET status = 'accepted', updated_at = ? WHERE id = ?").run(nowIso, assignment.id);
      this.insertEvent(attempt.runId, "accepted-result", { attemptId: attempt.id, assignmentId: assignment.id,
        text: input.summary || "The assignment result was accepted." });
      return { status: "accepted", attempt: this.attempt(attempt.id)!, assignment: this.assignment(assignment.id)!,
        alreadyAccepted: false };
    });
  }

  private storeArtifacts(runId: string, attemptId: string,
    artifacts: Array<{ kind: string; path?: string; sha256?: string; bytes?: number }> = []): void {
    const at = new Date().toISOString();
    const insert = this.database.prepare("INSERT INTO artifacts (id, run_id, attempt_id, kind, path, sha256, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const artifact of artifacts) {
      insert.run(newId("artifact"), runId, attemptId, artifact.kind.slice(0, 40),
        artifact.path?.slice(0, 2_000) ?? null, artifact.sha256?.slice(0, 64) ?? null,
        Number.isSafeInteger(artifact.bytes) ? artifact.bytes! : null, at);
    }
  }

  recordProgress(attemptId: string, summary: string, artifacts: Array<{ kind: string; path?: string; sha256?: string; bytes?: number }> = []): void {
    const attempt = this.attempt(attemptId);
    if (!attempt) throw new Error("The attempt was not found.");
    this.transaction(() => {
      this.storeArtifacts(attempt.runId, attemptId, artifacts);
      this.insertEvent(attempt.runId, "checkpoint", { attemptId, text: summary || "The worker saved progress." });
      this.database.prepare("UPDATE attempts SET last_seen_at = ?, evidence = ? WHERE id = ?")
        .run(new Date().toISOString(), summary.slice(0, 2_000), attemptId);
    });
  }

  artifacts(runId: string): ArtifactRecord[] {
    return this.database.prepare("SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at").all(runId).map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        id: String(row.id), runId: String(row.run_id),
        ...(text(row.attempt_id) ? { attemptId: String(row.attempt_id) } : {}),
        kind: String(row.kind),
        ...(text(row.path) ? { path: String(row.path) } : {}),
        ...(text(row.sha256) ? { sha256: String(row.sha256) } : {}),
        ...(row.bytes === null || row.bytes === undefined ? {} : { bytes: Number(row.bytes) }),
        createdAt: String(row.created_at),
      };
    });
  }

  private applyRow(row: Record<string, unknown> | undefined): ApplyRequestRecord | undefined {
    if (!row) return undefined;
    return {
      id: String(row.id),
      runId: String(row.run_id),
      attemptId: String(row.attempt_id),
      worktreeId: String(row.worktree_id),
      ownerId: String(row.owner_id),
      status: String(row.status) as ApplyStatus,
      token: String(row.token),
      branch: String(row.branch),
      targetCommit: String(row.target_commit),
      ...(text(row.patch) !== undefined ? { patch: String(row.patch) } : {}),
      patchTruncated: Number(row.patch_truncated) === 1,
      requestedAt: String(row.requested_at),
      ...(text(row.decided_at) ? { decidedAt: String(row.decided_at) } : {}),
      ...(text(row.commit_hash) ? { commit: String(row.commit_hash) } : {}),
      ...(text(row.reason) ? { reason: String(row.reason) } : {}),
      updatedAt: String(row.updated_at),
    };
  }

  /** One pending apply per attempt: a newer request withdraws the older one in the same commit. */
  createApplyRequest(input: {
    runId: string; attemptId: string; worktreeId: string; ownerId: string; token: string;
    branch: string; targetCommit: string; patch?: string; patchTruncated?: boolean;
  }): ApplyRequestRecord {
    return this.transaction(() => {
      const now = new Date().toISOString();
      this.database.prepare(`UPDATE apply_requests SET status = 'withdrawn', reason = ?, decided_at = ?, updated_at = ?
        WHERE attempt_id = ? AND status = 'pending'`)
        .run("Replaced by a newer apply request.", now, now, input.attemptId);
      const id = newId("apply");
      this.database.prepare(`INSERT INTO apply_requests
        (id, run_id, attempt_id, worktree_id, owner_id, status, token, branch, target_commit, patch, patch_truncated, requested_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`).run(
        id, input.runId, input.attemptId, input.worktreeId, input.ownerId, input.token, input.branch,
        input.targetCommit, input.patch ?? null, input.patchTruncated ? 1 : 0, now, now,
      );
      return this.applyRequest(id)!;
    });
  }

  applyRequest(id: string): ApplyRequestRecord | undefined {
    return this.applyRow(this.database.prepare("SELECT * FROM apply_requests WHERE id = ?").get(id) as Record<string, unknown> | undefined);
  }

  applyRequestsForRun(runId: string): ApplyRequestRecord[] {
    return this.database.prepare("SELECT * FROM apply_requests WHERE run_id = ? ORDER BY requested_at DESC, rowid DESC")
      .all(runId).flatMap((row) => {
        const parsed = this.applyRow(row as Record<string, unknown>);
        return parsed ? [parsed] : [];
      });
  }

  listApplyRequests(ownerId: string,
    options: { runId?: string; applyId?: string; status?: ApplyStatus; limit?: number } = {}): ApplyRequestRecord[] {
    const clauses = ["owner_id = ?"];
    const values: Array<string | number> = [ownerId];
    if (options.runId !== undefined) { clauses.push("run_id = ?"); values.push(options.runId); }
    if (options.applyId !== undefined) { clauses.push("id = ?"); values.push(options.applyId); }
    if (options.status !== undefined) { clauses.push("status = ?"); values.push(options.status); }
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
    values.push(limit);
    return this.database.prepare(`SELECT * FROM apply_requests WHERE ${clauses.join(" AND ")}
      ORDER BY requested_at DESC, rowid DESC LIMIT ?`).all(...values).flatMap((row) => {
        const parsed = this.applyRow(row as Record<string, unknown>);
        return parsed ? [parsed] : [];
      });
  }

  updateApplyRequest(id: string,
    patch: { status: ApplyStatus; decidedAt?: string; commit?: string; reason?: string }): ApplyRequestRecord {
    return this.transaction(() => {
      const current = this.applyRequest(id);
      if (!current) throw new Error("The apply request was not found.");
      const now = new Date().toISOString();
      this.database.prepare(`UPDATE apply_requests SET status = ?, decided_at = ?, commit_hash = ?, reason = ?, updated_at = ?
        WHERE id = ?`).run(patch.status, patch.decidedAt ?? current.decidedAt ?? null,
          patch.commit ?? current.commit ?? null, patch.reason ?? null, now, id);
      return this.applyRequest(id)!;
    });
  }

  registerWorker(input: { id: string; ownerId: string; name: string; kind: "native" | "external";
    capabilities: AssignmentCapability[]; projectIds: string[]; defaultMode?: WorkerExecutionMode; defaultRoute?: string }): WorkerRecord {
    const at = new Date().toISOString();
    this.database.prepare(`INSERT INTO workers (id, owner_id, name, kind, capabilities, project_ids, default_mode, default_route, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.id, input.ownerId, input.name, input.kind,
      JSON.stringify(input.capabilities), JSON.stringify(input.projectIds), input.defaultMode ?? null,
      input.defaultRoute ?? null, at, at);
    return this.worker(input.id)!;
  }

  worker(id: string): WorkerRecord | undefined {
    const row = this.database.prepare("SELECT * FROM workers WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const defaultMode = text(row.default_mode);
    return {
      id: String(row.id), ownerId: String(row.owner_id), name: String(row.name),
      kind: String(row.kind) as "native" | "external",
      capabilities: parseJson(row.capabilities, []) as AssignmentCapability[],
      projectIds: parseJson(row.project_ids, []) as string[],
      ...(defaultMode === "self" || defaultMode === "delegate" ? { defaultMode } : {}),
      ...(text(row.default_route) ? { defaultRoute: String(row.default_route) } : {}),
      createdAt: String(row.created_at), lastSeenAt: String(row.last_seen_at), revoked: Number(row.revoked) === 1,
    };
  }

  touchWorker(id: string): void {
    this.database.prepare("UPDATE workers SET last_seen_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  }

  /** A worker counts as present only if it registered or claimed within the lease window. */
  presentWorkers(ownerId: string, projectId: string, withinMs: number): WorkerRecord[] {
    const cutoff = new Date(Date.now() - withinMs).toISOString();
    return this.database.prepare("SELECT * FROM workers WHERE owner_id = ? AND revoked = 0 AND last_seen_at >= ?")
      .all(ownerId, cutoff).flatMap((row) => {
        const worker = this.worker(String((row as Record<string, unknown>).id));
        return worker && worker.projectIds.includes(projectId) ? [worker] : [];
      });
  }

  saveCredential(hash: string, credential: CredentialRecord): void {
    this.database.prepare("INSERT OR REPLACE INTO credentials (token_hash, owner_id, role, worker_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(hash, credential.ownerId, credential.role, credential.workerId ?? null, new Date().toISOString());
  }

  credential(hash: string): CredentialRecord | undefined {
    const row = this.database.prepare("SELECT * FROM credentials WHERE token_hash = ?").get(hash) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      ownerId: String(row.owner_id),
      role: String(row.role) as "owner" | "worker",
      ...(text(row.worker_id) ? { workerId: String(row.worker_id) } : {}),
    };
  }

  /** Deletes sign-in evidence past the hold window. One atomic statement keeps the table small. */
  pruneRouteProblems(now = Date.now()): number {
    const cutoff = new Date(now - ROUTE_PROBLEM_TTL_MS).toISOString();
    return Number(this.database.prepare(
      "DELETE FROM route_health WHERE observed_at < ? OR observed_at NOT LIKE '____-__-__T%'",
    ).run(cutoff).changes);
  }

  /** Sign-in evidence for one connector. Expired rows are removed, not only hidden. */
  routeProblems(now = Date.now()): RouteProblem[] {
    this.pruneRouteProblems(now);
    return this.database.prepare("SELECT * FROM route_health ORDER BY observed_at DESC").all().flatMap((raw) => {
      const row = raw as Record<string, unknown>;
      const observedAt = String(row.observed_at);
      if (!Number.isFinite(Date.parse(observedAt)) || now - Date.parse(observedAt) > ROUTE_PROBLEM_TTL_MS) return [];
      const problem: RouteProblem = {
        connector: String(row.connector), status: "auth-required", detail: String(row.detail), observedAt,
        ...(text(row.action) ? { action: String(row.action) } : {}),
      };
      return [problem];
    });
  }

  recordRouteProblem(input: { connector: string; detail: string; action?: string }, now = Date.now()): void {
    const at = new Date(now).toISOString();
    this.transaction(() => {
      this.pruneRouteProblems(now);
      this.database.prepare(`INSERT INTO route_health (connector, status, detail, action, observed_at)
        VALUES (?, 'auth-required', ?, ?, ?)
        ON CONFLICT(connector) DO UPDATE SET status = excluded.status, detail = excluded.detail,
          action = excluded.action, observed_at = excluded.observed_at`)
        .run(input.connector, input.detail.slice(0, 1_000), input.action ?? null, at);
    });
  }

  clearRouteProblem(connector: string): void {
    this.database.prepare("DELETE FROM route_health WHERE connector = ?").run(connector);
  }

  setMeta(key: string, value: string): void {
    this.database.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
  }

  meta(key: string): string | undefined {
    const row = this.database.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Record<string, unknown> | undefined;
    return typeof row?.value === "string" ? row.value : undefined;
  }

  /**
   * Runtime restart reconciliation. Accepted jobs stay; work that was mid-launch becomes
   * interrupted with an explanation and is never replayed. Waiting and queued runs are resumed.
   */
  reconcile(): { interrupted: string[]; expiredLeases: number; waiting: string[] } {
    return this.transaction(() => {
      const now = new Date().toISOString();
      const interrupted: string[] = [];
      const inflight = this.database.prepare("SELECT * FROM runs WHERE status IN ('planning', 'running', 'cancelling')").all();
      for (const raw of inflight) {
        const run = this.runRow(raw as Record<string, unknown>);
        if (!run) continue;
        const openAttempts = this.attemptsForRun(run.id).filter((attempt) => attempt.status === "leased");
        if (run.cancelRequested || run.status === "cancelling") {
          // Cancellation already reached the durable record. Do not report it as an interruption.
          this.database.prepare("UPDATE runs SET status = 'cancelled', reason = ?, finished_at = ?, updated_at = ? WHERE id = ?")
            .run("The runtime stopped after cancellation was requested. No further provider work was started.", now, now, run.id);
          this.insertEvent(run.id, "cancelled", { text: "The run was cancelled across a runtime restart. Saved worktrees and results are kept." });
          continue;
        }
        this.database.prepare("UPDATE runs SET status = 'interrupted', reason = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ?")
          .run("The Honeycomb runtime stopped while this run was in progress. Honeycomb did not replay the provider launch automatically; review the saved attempts and start a new run if needed.",
            "The runtime stopped during this run.", now, now, run.id);
        this.insertEvent(run.id, "interrupted", {
          text: "The runtime stopped during this run. Saved work is kept; an ambiguous launch is not replayed.",
          attempts: openAttempts.map((attempt) => ({ attemptId: attempt.id, connector: attempt.connector, model: attempt.model,
            worktreePath: attempt.worktreePath })),
        });
        interrupted.push(run.id);
      }
      const expired = this.database.prepare("UPDATE attempts SET status = 'expired' WHERE status = 'leased'").run();
      this.database.prepare("UPDATE assignments SET status = 'expired', updated_at = ? WHERE status = 'leased'").run(now);
      const waiting = this.database.prepare("SELECT id FROM runs WHERE status IN ('queued', 'waiting')").all()
        .map((row) => String((row as Record<string, unknown>).id));
      return { interrupted, expiredLeases: Number(expired.changes), waiting };
    });
  }
}
