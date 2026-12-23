import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { WorkflowRun } from "../shared/contracts.js";

const SAVED_STATUSES: readonly string[] = ["running", "waiting", "stopping", "completed", "failed", "cancelled", "interrupted"];

function isSavedRun(value: unknown): value is WorkflowRun {
  if (!value || typeof value !== "object") return false;
  const run = value as Partial<WorkflowRun>;
  return typeof run.id === "string" && typeof run.workflowId === "string" &&
    typeof run.status === "string" && SAVED_STATUSES.includes(run.status) &&
    Array.isArray(run.steps) && Boolean(run.definition) && Array.isArray(run.definition?.steps) &&
    typeof run.startedAt === "string" && Number.isInteger(run.currentIndex) && (run.currentIndex ?? -1) >= 0;
}

/** Workflow run records live in userData so the project never gains run history. */
export function createWorkflowRunStore(filename: () => string) {
  let pending = Promise.resolve(true);
  return {
    async load(): Promise<WorkflowRun[]> {
      try {
        const saved = JSON.parse(await readFile(filename(), "utf8"));
        if (saved?.version === 1 && Array.isArray(saved.runs)) {
          const runs = saved.runs.filter(isSavedRun) as WorkflowRun[];
          // A dropped record is reported, never silent, and the readable runs still load.
          if (runs.length !== saved.runs.length) {
            console.error(`Dropped ${saved.runs.length - runs.length} unreadable workflow run record(s).`);
          }
          return runs;
        }
        if (saved !== undefined && saved !== null) console.error("Ignored workflow history that is not version 1.");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Could not read workflow history", error);
      }
      return [];
    },
    save(runs: readonly WorkflowRun[]) {
      const data = JSON.stringify({ version: 1, runs });
      const path = filename();
      pending = pending.then(async () => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(`${path}.tmp`, data, { mode: 0o600 });
        await rename(`${path}.tmp`, path);
        return true;
      }).catch((error) => {
        console.error("Could not save workflow history", error);
        return false;
      });
      return pending;
    },
    flush: () => pending,
  };
}
