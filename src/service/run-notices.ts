import type { RuntimeRunView } from "../shared/runtime.js";

type Run = Pick<RuntimeRunView, "runId" | "status" | "waitingReason">;
const NOTABLE = new Set(["waiting", "completed", "failed", "interrupted"]);

/**
 * Picks the background runs worth a desktop notification from each fresh list.
 * The first list only records what happened before the app opened. A run first seen later is new,
 * so one that starts and finishes between two lists is still reported.
 */
export function createRunNotices() {
  let known: Map<string, string> | undefined;
  return <T extends Run>(runs: T[]): T[] => {
    const previous = known;
    const next = new Map<string, string>();
    const notable = runs.filter((run) => {
      const before = previous?.get(run.runId) ?? "";
      // A run that resumes and then waits for the same reason again is not news.
      const state = NOTABLE.has(run.status) ? `${run.status}:${run.waitingReason ?? ""}` : before;
      next.set(run.runId, state);
      return previous !== undefined && state !== before;
    });
    known = next;
    return notable;
  };
}
