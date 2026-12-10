import { appendFile, copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buildIndex, isJournalRecord, JOURNAL_VERSION, recordKey } from "../shared/usage-journal.js";
import type { JournalIndex, JournalRecord } from "../shared/usage-journal.js";

const EXPORT_FORMAT = "honeycomb-usage-export";
const MAX_IMPORT_BYTES = 256 * 1024 * 1024;
const KEEP_BACKUPS = 7;

/**
 * Append-only JSON Lines journal behind a small interface. A transactional SQLite store can replace it once a
 * packaged driver is verified on Windows; callers only use this surface. Source events and observations are
 * kept indefinitely: nothing here prunes history.
 */
export function createUsageStore(file: () => string, backupDirectory: () => string) {
  const records = new Map<string, JournalRecord>();
  let cached: JournalIndex | undefined;
  let writes: Promise<unknown> = Promise.resolve();
  let writeError: unknown;
  let lines = 0;
  const health = { loaded: 0, corruptLines: 0, quarantined: undefined as string | undefined };

  function queue(job: () => Promise<unknown>) {
    const run = writes.then(job);
    writes = run.catch((error) => { writeError = error; console.error("Could not save usage journal", error); });
    return run;
  }

  async function ensureDirectory() {
    await mkdir(dirname(file()), { recursive: true });
  }

  async function writeSnapshot() {
    await ensureDirectory();
    const path = file();
    const text = [...records.values()].map((record) => JSON.stringify(record)).join("\n");
    await writeFile(`${path}.tmp`, text ? `${text}\n` : "", { mode: 0o600 });
    await rename(`${path}.tmp`, path);
    lines = records.size;
    writeError = undefined;
  }

  /** Atomically rewrite the journal with one line per record. */
  function compact() {
    return queue(writeSnapshot);
  }

  /** Idempotent: an identical record already stored is skipped. Returns the number actually written. */
  function append(items: Iterable<JournalRecord>) {
    const fresh: JournalRecord[] = [];
    for (const item of items) {
      if (!isJournalRecord(item)) continue;
      const key = recordKey(item);
      const existing = records.get(key);
      if (existing && JSON.stringify(existing) === JSON.stringify(item)) continue;
      records.set(key, item);
      fresh.push(item);
    }
    if (!fresh.length) return 0;
    cached = undefined;
    lines += fresh.length;
    const text = `${fresh.map((record) => JSON.stringify(record)).join("\n")}\n`;
    void queue(async () => {
      // A failed append left memory ahead of disk. Persist the complete state before accepting recovery.
      if (writeError) { await writeSnapshot(); return; }
      await ensureDirectory();
      await appendFile(file(), text, { mode: 0o600 });
    });
    return fresh.length;
  }

  return {
    health,
    append,
    async load() {
      let text: string;
      try {
        text = await readFile(file(), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        lines++;
        try {
          const record: unknown = JSON.parse(line);
          if (isJournalRecord(record)) records.set(recordKey(record), record);
          else health.corruptLines++;
        } catch {
          health.corruptLines++;
        }
      }
      health.loaded = records.size;
      cached = undefined;
      if (health.corruptLines > 0) {
        // Keep the unreadable original for inspection; valid records continue to work.
        const directory = backupDirectory();
        await mkdir(directory, { recursive: true });
        health.quarantined = join(directory, `corrupt-${Date.now()}.jsonl`);
        await copyFile(file(), health.quarantined);
      }
      if (health.corruptLines > 0 || lines > records.size * 2 + 500) await compact();
    },
    has: (kind: JournalRecord["kind"], id: string) => records.has(`${kind}:${id}`),
    get: (kind: JournalRecord["kind"], id: string) => records.get(`${kind}:${id}`),
    size: () => records.size,
    index(): JournalIndex {
      return cached ??= buildIndex(records.values());
    },
    async flush() {
      await writes;
      if (writeError) throw writeError;
    },
    compact,
    /** A verified copy: reading it back must give the same number of records. Keeps the newest few. */
    async backup(now = Date.now()) {
      await writes;
      if (writeError) throw writeError;
      if (!records.size) return undefined;
      const directory = backupDirectory();
      await mkdir(directory, { recursive: true });
      const stamp = new Date(now).toISOString().replaceAll(":", "-").replace(/\..*$/, "");
      const target = join(directory, `usage-journal-${stamp}.jsonl`);
      await copyFile(file(), target);
      const copied = (await readFile(target, "utf8")).split("\n").filter((line) => line.trim()).length;
      if (copied < records.size) {
        await rm(target, { force: true });
        throw new Error("The usage backup could not be verified.");
      }
      const old = (await readdir(directory)).filter((name) => /^usage-journal-.*\.jsonl$/.test(name)).sort().reverse().slice(KEEP_BACKUPS);
      for (const name of old) await rm(join(directory, name), { force: true });
      return target;
    },
    exportJson(now = Date.now()) {
      return JSON.stringify({ format: EXPORT_FORMAT, version: JOURNAL_VERSION, exportedAt: new Date(now).toISOString(), records: [...records.values()] });
    },
    /** Merge an export. Re-importing the same file adds nothing. */
    importJson(text: string) {
      if (text.length > MAX_IMPORT_BYTES) throw new Error("This usage export is too large to import.");
      const data = JSON.parse(text) as { format?: unknown; version?: unknown; records?: unknown } | null;
      if (!data || data.format !== EXPORT_FORMAT || data.version !== JOURNAL_VERSION || !Array.isArray(data.records)) {
        throw new Error("This is not a Honeycomb usage export.");
      }
      const valid = data.records.filter(isJournalRecord);
      // An older export must not roll back a live run's status or cumulative counters.
      return { added: append(valid.filter((record) => !records.has(recordKey(record)))), rejected: data.records.length - valid.length };
    },
  };
}

export type UsageStore = ReturnType<typeof createUsageStore>;
