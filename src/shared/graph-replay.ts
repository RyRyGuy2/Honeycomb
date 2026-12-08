import type {
  GraphApproval, GraphAttemptStatus, GraphExecution, GraphExecutionEvent, GraphMessage,
} from "./agent-graph.js";

/** One recorded attempt as it looked at the replayed revision. */
export interface GraphReplayAttempt {
  configId: string;
  id: string;
  task: string;
  status: GraphAttemptStatus;
  runId?: string;
  startedAt?: string;
  finishedAt?: string;
  result?: string;
}

/**
 * A read-only view of one revision of a recorded execution. It holds only facts the
 * record actually stores per revision, so it never invents a status or a definition.
 */
export interface GraphReplayFrame {
  revision: number;
  at?: string;
  events: GraphExecutionEvent[];
  messages: GraphMessage[];
  approvals: GraphApproval[];
  attempts: GraphReplayAttempt[];
  /** What this history does not store per revision, named instead of guessed. */
  missing: string[];
}

export const REPLAY_MISSING: readonly string[] = [
  "each agent's status at that revision",
  "the definition as it was at that revision",
  "provider replies that were never saved",
];

/** Rebuilds recorded facts up to `revision`. Nothing is started, resumed or re-sent. */
export function graphReplay(execution: GraphExecution, revision?: number): GraphReplayFrame {
  const highest = Math.max(1, execution.revision);
  const limit = typeof revision === "number" && Number.isSafeInteger(revision)
    ? Math.min(highest, Math.max(1, revision))
    : highest;
  const events = execution.events.filter((event) => event.revision <= limit);
  const at = events.at(-1)?.at;
  // Records are written in order, so a timestamp at or before the cutoff was already recorded.
  const recorded = (value: string | undefined) => (!at ? true : !value || value <= at);
  const messages = execution.messages.filter((message) => recorded(message.createdAt));
  const approvals = execution.approvals.filter((approval) => recorded(approval.createdAt) && recorded(approval.decidedAt));
  const attempts: GraphReplayAttempt[] = [];
  for (const agent of execution.agents) {
    for (const attempt of agent.attempts) {
      if (!recorded(attempt.startedAt)) continue;
      attempts.push({ configId: agent.configId, id: attempt.id, task: attempt.task, status: attempt.status,
        ...(attempt.runId ? { runId: attempt.runId } : {}),
        ...(attempt.startedAt ? { startedAt: attempt.startedAt } : {}),
        ...(attempt.finishedAt ? { finishedAt: attempt.finishedAt } : {}),
        ...(attempt.result ? { result: attempt.result } : {}) });
    }
  }
  return { revision: limit, ...(at ? { at } : {}), events, messages, approvals, attempts, missing: [...REPLAY_MISSING] };
}
