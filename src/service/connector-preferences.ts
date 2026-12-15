import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CliProviderId } from "../shared/contracts.js";
import { isCliProvider } from "../shared/editing.js";
import { asRecord } from "../shared/records.js";

function requireCliProvider(value: unknown): CliProviderId {
  if (!isCliProvider(value)) throw new Error("Choose a CLI connector.");
  return value;
}

export function createConnectorPreferences(filename: () => string) {
  let hidden = new Set<CliProviderId>();
  let pending = Promise.resolve();
  let unreadable = false;

  function update(change: (next: Set<CliProviderId>) => void): Promise<void> {
    const job = pending.then(async () => {
      if (unreadable) {
        throw new Error("Honeycomb could not read the saved connector preferences file. Restore it before changing connectors.");
      }
      const next = new Set(hidden);
      change(next);
      const file = filename();
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify({ version: 1, hidden: [...next] }), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
      hidden = next;
    });
    pending = job.then(() => {}, () => {});
    return job;
  }

  return {
    async load() {
      try {
        const data = asRecord(JSON.parse(await readFile(filename(), "utf8")));
        if (data?.version !== 1 || !Array.isArray(data.hidden)) throw new Error("Invalid connector preferences file.");
        hidden = new Set(data.hidden.flatMap((id: unknown) => isCliProvider(id) ? [id] : []));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          unreadable = true;
          throw error;
        }
      }
    },
    isHidden: (id: unknown) => isCliProvider(id) && hidden.has(id),
    list: () => [...hidden],
    hide(id: unknown) {
      return update((next) => { next.add(requireCliProvider(id)); });
    },
    restore(id: unknown) {
      return update((next) => { next.delete(requireCliProvider(id)); });
    },
  };
}
