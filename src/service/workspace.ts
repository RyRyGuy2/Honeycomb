import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AppState } from "../shared/contracts.js";

export function createWorkspaceStore(filename: () => string) {
  let pending = Promise.resolve(true);
  let damagedCopy: string | undefined;
  return {
    async load(): Promise<AppState | undefined> {
      try {
        const saved = JSON.parse(await readFile(filename(), "utf8"));
        if (saved?.version === 1 && Array.isArray(saved.projects) && Array.isArray(saved.runs)) {
          return saved;
        }
        throw new Error("The history file is not in a known format.");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        console.error("Could not read Honeycomb history", error);
        // The next save would replace the file, so the damaged one is kept beside it. A failed copy stops the start instead.
        const copy = join(dirname(filename()), `workspace.damaged-${new Date().toISOString().slice(0, 19).replace(/:/g, "")}.json`);
        await copyFile(filename(), copy);
        damagedCopy = copy;
      }
    },
    save(state: AppState) {
      const data = JSON.stringify({ ...state, version: 1 });
      const path = filename();
      pending = pending.then(async () => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(`${path}.tmp`, data, { mode: 0o600 });
        await rename(`${path}.tmp`, path);
        return true;
      }).catch((error) => {
        console.error("Could not save Honeycomb history", error);
        return false;
      });
      return pending;
    },
    /** Where an unreadable history file was set aside during this start. */
    damaged: () => damagedCopy,
    flush: () => pending,
  };
}
