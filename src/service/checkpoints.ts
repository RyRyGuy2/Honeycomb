import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { WorkflowRun } from "../shared/contracts.js";
import {
  CHECKPOINT_VERSION, MAX_CHECKPOINTS, checkpointExportFile, checkpointFromContinuousRun, checkpointMarkdown, continuousJobFromCheckpoint,
  parseCheckpointExport, validateCheckpoint,
} from "../shared/checkpoints.js";
import type { Checkpoint, ContinuousResumeResult, ContinuousResumeTarget } from "../shared/checkpoints.js";

interface CheckpointFile {
  version: typeof CHECKPOINT_VERSION;
  checkpoints: readonly Checkpoint[];
}

/**
 * Checkpoints live beside Honeycomb's other app data, never in the tracked project.
 * Writes are atomic and serialized so a crash leaves either the old or new file.
 */
export function createCheckpointStore(filename: () => string) {
  let saved: Checkpoint[] | undefined;
  let pending = Promise.resolve(true);

  async function read() {
    if (saved) return saved;
    try {
      const data = JSON.parse(await readFile(filename(), "utf8")) as Partial<CheckpointFile>;
      if (data?.version !== CHECKPOINT_VERSION || !Array.isArray(data.checkpoints)) return saved = [];
      saved = data.checkpoints.flatMap((entry) => {
        try {
          return [validateCheckpoint(entry)];
        } catch {
          return [];
        }
      }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_CHECKPOINTS);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Could not read checkpoints", error);
      saved = [];
    }
    return saved;
  }

  function write(checkpoints: readonly Checkpoint[]) {
    const data = JSON.stringify({ version: CHECKPOINT_VERSION, checkpoints } satisfies CheckpointFile);
    const path = filename();
    pending = pending.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, data, { mode: 0o600 });
      await rename(`${path}.tmp`, path);
      return true;
    }).catch((error) => {
      console.error("Could not save checkpoints", error);
      return false;
    });
    return pending;
  }

  const store = {
    async list() {
      return (await read()).map((checkpoint) => ({ ...checkpoint }));
    },
    find: async (id: string) => (await read()).find((checkpoint) => checkpoint.id === id),
    save(value: unknown) {
      const checkpoint = validateCheckpoint(value);
      return pending.then(async () => {
        const checkpoints = await read();
        const rest = checkpoints.filter((entry) => entry.id !== checkpoint.id);
        saved = [checkpoint, ...rest].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_CHECKPOINTS);
        return write(saved);
      });
    },
    async exportMarkdown(id: string) {
      const checkpoint = (await read()).find((entry) => entry.id === id);
      return checkpoint ? checkpointMarkdown(checkpoint) : undefined;
    },
    async exportFile(id: string) {
      const checkpoint = (await read()).find((entry) => entry.id === id);
      return checkpoint ? checkpointExportFile(checkpoint) : undefined;
    },
    /**
     * Validates an imported file and stores it. Re-importing the same run updates its
     * existing record; a different run that happens to share the id is kept beside it.
     */
    async importFile(source: string) {
      const imported = parseCheckpointExport(source);
      const checkpoints = await read();
      const own = checkpoints.find((entry) => entry.sourceRunId === imported.sourceRunId);
      const taken = checkpoints.find((entry) => entry.id === imported.id);
      const checkpoint = own
        ? (imported.updatedAt > own.updatedAt ? { ...imported, id: own.id } : own)
        : taken ? { ...imported, id: `${imported.id}-${randomUUID().slice(0, 8)}` } : imported;
      saved = [checkpoint, ...checkpoints.filter((entry) => entry.id !== checkpoint.id)]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_CHECKPOINTS);
      await write(saved);
      return { ...checkpoint };
    },
    /** On restart, unfinished tasks are recoverable but no writer may still be running. */
    async markInterrupted(now = new Date().toISOString()) {
      const checkpoints = await read();
      let changed = 0;
      for (const checkpoint of checkpoints) {
        if (checkpoint.status !== "active") continue;
        checkpoint.status = "interrupted";
        checkpoint.updatedAt = now;
        const pendingNote = checkpoint.continuous
          ? "The app closed before this continuous job finished. Completed milestones are preserved; verify the worktree, then resume."
          : "The app closed before this task finished. Verify the worktree, then resume.";
        if (!checkpoint.pending.includes(pendingNote)) checkpoint.pending.push(pendingNote);
        changed++;
      }
      if (changed) await write(checkpoints);
      return changed;
    },
    /** Creates or updates the checkpoint for a Smart continuous job and saves it. */
    async saveContinuous(run: WorkflowRun, now = new Date().toISOString()) {
      const checkpoint = checkpointFromContinuousRun(run, now);
      await store.save(checkpoint);
      return { ...checkpoint };
    },
    /** Restores continuous milestone state from a stored checkpoint after local safety checks. */
    async resumeContinuous(id: string, target: ContinuousResumeTarget = {}): Promise<ContinuousResumeResult> {
      const checkpoint = (await read()).find((entry) => entry.id === id);
      if (!checkpoint) throw new Error("This checkpoint is no longer available.");
      return continuousJobFromCheckpoint(checkpoint, target);
    },
    flush: () => pending,
  };
  return store;
}
