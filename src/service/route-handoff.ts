/**
 * One durable route switch for a workflow step. The order is fixed: running, stopping (with a
 * confirmed termination), checkpointing, selecting, starting, running. The intended switch is
 * saved before the new worker starts, so a crash cannot hide it. A stop that is not confirmed in
 * time parks the job and never grants a second writer. An unconfirmed launch becomes interrupted
 * and is reconciled, never replayed.
 *
 * The module is pure. The caller supplies the stop, checkpoint, selection, launch, persistence and
 * clock, and it keeps the worktree lease. Nothing here starts work by itself.
 */

export type HandoffPhase =
  | "running" | "stopping" | "checkpointing" | "selecting" | "starting" | "interrupted" | "parked";

export interface HandoffSelection {
  routeId: string;
  /** Caller data such as the connector and model. Never a secret. */
  detail?: string;
}

export interface HandoffAttempt {
  routeId: string;
  startedAt: number;
  /** Absent until the launch confirms a run ID. */
  runId?: string;
}

/** The whole switch, small enough to save with the run. `phase` says where a restart resumes. */
export interface HandoffRecord {
  id: string;
  phase: HandoffPhase;
  /** The route of the attempt that was running when the switch began. */
  currentRouteId?: string;
  /** The route this switch intends to start. Written before the launch. */
  nextRouteId?: string;
  /** Checkpoint taken before the new worker started, when the step took one. */
  checkpoint?: string;
  attempts: HandoffAttempt[];
  updatedAt: number;
  reason?: string;
}

export type HandoffResult =
  | { status: "running"; record: HandoffRecord; runId: string }
  | { status: "parked"; record: HandoffRecord; reason: string }
  | { status: "interrupted"; record: HandoffRecord; reason: string };

export const STOP_TIMEOUT_REASON =
  "The previous worker did not confirm that it stopped. The switch is parked and no new worker was started.";
export const NO_ROUTE_REASON = "No route in the saved policy can run this step.";
export const AMBIGUOUS_LAUNCH_REASON =
  "The launch did not confirm whether it started. It is marked interrupted and is never replayed.";

const POLL_INTERVAL_MS = 250;
const WAIT_TIMEOUT_MS = 30_000;

export interface HandoffRequest {
  record: HandoffRecord;
  /** True only when the old writer is confirmed gone. Called again on each poll. */
  stop: (routeId: string | undefined) => Promise<boolean>;
  checkpoint: () => Promise<string | undefined>;
  select: () => HandoffSelection | undefined;
  start: (selection: HandoffSelection) => Promise<string>;
  save: (record: HandoffRecord) => Promise<void>;
  now: () => number;
  /** Injected pause between stop polls. Tests pass one that advances a fake clock. */
  wait?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
}

export function newHandoffRecord(id: string, now: number, currentRouteId?: string): HandoffRecord {
  return {
    id,
    phase: "running",
    attempts: [],
    updatedAt: now,
    ...(currentRouteId ? { currentRouteId } : {}),
  };
}

function pause(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Polls the stop check until it is confirmed or the deadline passes. A deadline is never a launch. */
async function awaitTermination(request: HandoffRequest, routeId: string | undefined): Promise<boolean> {
  const wait = request.wait ?? pause;
  const pollIntervalMs = request.pollIntervalMs ?? POLL_INTERVAL_MS;
  const deadline = request.now() + (request.waitTimeoutMs ?? WAIT_TIMEOUT_MS);
  let first = true;
  for (;;) {
    if (!first && request.now() >= deadline) return false;
    first = false;
    if (await request.stop(routeId)) return true;
    if (request.now() >= deadline) return false;
    await wait(pollIntervalMs);
  }
}

/**
 * Runs one switch. Every phase change is saved before the work it describes, and the launch only
 * happens after the stopping, checkpointing and selecting phases are saved.
 */
export async function switchRoute(request: HandoffRequest): Promise<HandoffResult> {
  const { record } = request;

  // running -> stopping. Persisted first, so a restart knows a switch was in flight.
  let next: HandoffRecord = { ...record, phase: "stopping", updatedAt: request.now() };
  await request.save(next);
  if (next.currentRouteId) {
    const stopped = await awaitTermination(request, next.currentRouteId);
    if (!stopped) {
      const parked: HandoffRecord = { ...next, phase: "parked", reason: STOP_TIMEOUT_REASON, updatedAt: request.now() };
      await request.save(parked);
      return { status: "parked", record: parked, reason: STOP_TIMEOUT_REASON };
    }
  }

  // stopping -> checkpointing.
  next = { ...next, phase: "checkpointing", updatedAt: request.now() };
  await request.save(next);
  const checkpoint = await request.checkpoint();
  if (checkpoint !== undefined) next = { ...next, checkpoint };

  // checkpointing -> selecting. A step with no eligible route is parked, never launched.
  next = { ...next, phase: "selecting", updatedAt: request.now() };
  await request.save(next);
  const selection = request.select();
  if (!selection) {
    const parked: HandoffRecord = { ...next, phase: "parked", reason: NO_ROUTE_REASON, updatedAt: request.now() };
    await request.save(parked);
    return { status: "parked", record: parked, reason: NO_ROUTE_REASON };
  }

  // selecting -> starting. The intended route and a new attempt are saved before the launch.
  const intent: HandoffRecord = {
    ...next,
    phase: "starting",
    nextRouteId: selection.routeId,
    updatedAt: request.now(),
    attempts: [...next.attempts, { routeId: selection.routeId, startedAt: request.now() }],
  };
  await request.save(intent);

  let runId: string;
  try {
    runId = await request.start(selection);
  } catch (error) {
    return interrupted(request, intent, error instanceof Error ? error.message : String(error));
  }
  if (!runId) return interrupted(request, intent, AMBIGUOUS_LAUNCH_REASON);

  // starting -> running. The confirmed run ID is recorded on the attempt that was just started.
  const attempts: HandoffAttempt[] = intent.attempts.map((attempt, index) =>
    index === intent.attempts.length - 1 ? { ...attempt, runId } : attempt);
  const running: HandoffRecord = {
    id: intent.id,
    phase: "running",
    currentRouteId: selection.routeId,
    attempts,
    updatedAt: request.now(),
    ...(intent.checkpoint !== undefined ? { checkpoint: intent.checkpoint } : {}),
  };
  await request.save(running);
  return { status: "running", record: running, runId };
}

async function interrupted(request: HandoffRequest, record: HandoffRecord, detail: string): Promise<HandoffResult> {
  const reason = detail === AMBIGUOUS_LAUNCH_REASON ? detail : `${AMBIGUOUS_LAUNCH_REASON} ${detail}`;
  const stopped: HandoffRecord = { ...record, phase: "interrupted", reason, updatedAt: request.now() };
  await request.save(stopped);
  return { status: "interrupted", record: stopped, reason };
}

/**
 * Reads a saved switch after a restart. It reports the state and never launches. A switch that was
 * starting when the app died is interrupted, because the launch may have happened.
 */
export function reconcile(record: HandoffRecord): HandoffResult {
  if (record.phase === "parked") {
    return { status: "parked", record, reason: record.reason ?? STOP_TIMEOUT_REASON };
  }
  if (record.phase === "running") {
    const attempt = [...record.attempts].reverse().find((entry) => entry.runId !== undefined);
    if (attempt?.runId) return { status: "running", record, runId: attempt.runId };
    return { status: "interrupted", record, reason: `${AMBIGUOUS_LAUNCH_REASON} The running attempt has no run ID.` };
  }
  return {
    status: "interrupted",
    record,
    reason: `${AMBIGUOUS_LAUNCH_REASON} The switch stopped in the ${record.phase} phase.`,
  };
}
