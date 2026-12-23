import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { access, lstat, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { asRecord } from "../shared/records.js";
import { redactKeys } from "../shared/secrets.js";
import type { BackupStatus } from "../shared/app-info.js";
import { MIN_BACKUP_PASSPHRASE } from "../shared/app-info.js";
import { isStatePath, RUNTIME_DATABASE, STATE_DIRECTORIES, STATE_FILES } from "./app-data.js";

const compress = promisify(gzip);
const expand = promisify(gunzip);
const MAGIC = Buffer.from("HONEYCOMB-BACKUP-1\n");
const SALT = 16;
const IV = 12;
const TAG = 16;
const MAX_BACKUP = 512 * 1024 * 1024;
const MAX_DATA = 1024 * 1024 * 1024;
const KEEP = 7;
const DAY = 24 * 60 * 60 * 1000;
const RESTORE = "restore.pending";
const RESTORE_SAVED = "restore.saved";
/** The data that a restore replaced. Only the latest is kept. */
export const BEFORE_RESTORE = "before-restore";

type Files = Map<string, Buffer>;

export function requireBackupPassphrase(value: unknown) {
  if (typeof value !== "string" || value.length < MIN_BACKUP_PASSPHRASE || value.length > 1_000) {
    throw new Error(`Use a passphrase of at least ${MIN_BACKUP_PASSPHRASE} characters.`);
  }
  return value;
}

/** Slow on purpose: a stolen backup can only be guessed at this speed. */
function deriveKey(passphrase: string, salt: Buffer) {
  return new Promise<Buffer>((done, fail) => {
    scrypt(passphrase.normalize("NFKC"), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 },
      (error, key) => error ? fail(error) : done(key));
  });
}

/**
 * Copies the background run history while the runtime may be using it. Credentials are left out, and
 * runs that were still active are closed, so restoring an old backup never restarts paid work.
 */
async function snapshotRuntime(root: string) {
  const source = join(root, RUNTIME_DATABASE);
  if (!(await lstat(source).catch(() => undefined))?.isFile()) return undefined;
  const { DatabaseSync } = await import("node:sqlite");
  const copy = join(root, "runtime", "backup-snapshot.tmp");
  await rm(copy, { force: true });
  try {
    const live = new DatabaseSync(source);
    try {
      live.exec("PRAGMA busy_timeout = 5000;");
      live.prepare("VACUUM INTO ?").run(copy);
    } finally {
      live.close();
    }
    const snapshot = new DatabaseSync(copy);
    try {
      snapshot.exec(`DELETE FROM credentials;
        UPDATE runs SET status = 'interrupted', reason = 'This run was still active when the backup was made.', finished_at = updated_at
          WHERE status NOT IN ('completed', 'failed', 'cancelled', 'interrupted');
        VACUUM;`);
    } finally {
      snapshot.close();
    }
    return await readFile(copy);
  } finally {
    await rm(copy, { force: true });
  }
}

/** Everything a backup holds: the saved files and the background run history. */
export async function collectState(root: string): Promise<Files> {
  const files = await collectFiles(root);
  const runtime = await snapshotRuntime(root);
  if (runtime) files.set(RUNTIME_DATABASE, runtime);
  return files;
}

/** Reads saved state only. Links are skipped, so a backup never reaches outside the data folder. */
async function collectFiles(root: string): Promise<Files> {
  const files: Files = new Map();
  async function add(path: string) {
    const full = join(root, path);
    const info = await lstat(full).catch(() => undefined);
    if (info?.isFile() && isStatePath(path)) files.set(path, await readFile(full));
    else if (info?.isDirectory()) {
      for (const name of (await readdir(full)).sort()) if (!name.endsWith(".tmp")) await add(`${path}/${name}`);
    }
  }
  for (const path of [...STATE_FILES, ...STATE_DIRECTORIES]) await add(path);
  return files;
}

/** The passphrase's salt is stored in the file, so the passphrase alone opens it on any computer. */
export async function sealBackup(files: Files, key: Buffer, salt: Buffer, createdAt: string) {
  const data = await compress(JSON.stringify({ createdAt, files: [...files].map(([path, value]) => [path, value.toString("base64")]) }));
  const header = Buffer.concat([MAGIC, salt]);
  const iv = randomBytes(IV);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(header);
  const sealed = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([header, iv, cipher.getAuthTag(), sealed]);
}

export async function openBackup(backup: Buffer, secret: { passphrase: string } | { key: Buffer }) {
  const header = backup.subarray(0, MAGIC.length + SALT);
  const body = MAGIC.length + SALT + IV + TAG;
  if (backup.length <= body || !header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("This file is not a Honeycomb backup.");
  const key = "key" in secret ? secret.key : await deriveKey(secret.passphrase, header.subarray(MAGIC.length));
  let data: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, backup.subarray(header.length, header.length + IV))
      .setAAD(header).setAuthTag(backup.subarray(header.length + IV, body));
    data = Buffer.concat([decipher.update(backup.subarray(body)), decipher.final()]);
  } catch {
    throw new Error("The passphrase is wrong, or the backup is damaged.");
  }
  const saved = asRecord(JSON.parse((await expand(data, { maxOutputLength: MAX_DATA })).toString("utf8")));
  if (!Array.isArray(saved?.files) || typeof saved.createdAt !== "string") throw new Error("The backup is damaged.");
  const files: Files = new Map();
  for (const entry of saved.files as unknown[]) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "string" || !isStatePath(entry[0])) {
      throw new Error("The backup holds a file Honeycomb does not recognize.");
    }
    files.set(entry[0], Buffer.from(entry[1], "base64"));
  }
  return { createdAt: saved.createdAt, files };
}

async function writeWhole(path: string, data: string | Buffer) {
  const file = await open(`${path}.tmp`, "w", 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(`${path}.tmp`, path);
}

async function writeFiles(root: string, files: Files) {
  for (const [path, data] of files) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), data, { mode: 0o600 });
  }
}

const exists = (path: string) => access(path).then(() => true, () => false);

/** Puts a checked backup beside the live data. Nothing changes until the next start. */
export async function stageRestore(root: string, files: Files) {
  const staging = join(root, `${RESTORE}.tmp`);
  await rm(staging, { recursive: true, force: true });
  await rm(join(root, RESTORE), { recursive: true, force: true });
  await rm(join(root, RESTORE_SAVED), { force: true });
  await mkdir(staging, { recursive: true });
  await writeFiles(staging, files);
  await rename(staging, join(root, RESTORE));
}

/**
 * Finishes a restore before any saved state is opened. Every step can be repeated, so an
 * interrupted restore completes on the next start. `stopRuntime` must release the run database.
 */
export async function applyPendingRestore(root: string, stopRuntime: () => Promise<unknown>) {
  const staged = join(root, RESTORE);
  if (!await exists(staged)) return false;
  // Backups made before run history was included leave the current history alone.
  const runtime = await readFile(join(staged, RUNTIME_DATABASE)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const databaseFiles = runtime ? ["", "-wal", "-shm"].map((suffix) => RUNTIME_DATABASE + suffix) : [];
  if (runtime) await stopRuntime();
  if (!await exists(join(root, RESTORE_SAVED))) {
    const kept = join(root, BEFORE_RESTORE);
    await rm(kept, { recursive: true, force: true });
    await mkdir(kept, { recursive: true });
    const current = await collectFiles(root);
    for (const path of databaseFiles) if (await exists(join(root, path))) current.set(path, await readFile(join(root, path)));
    await writeFiles(kept, current);
    // From here on the live files may be half replaced, so they are not copied again.
    await writeFile(join(root, RESTORE_SAVED), "", { mode: 0o600 });
  }
  const files = await collectFiles(staged);
  if (runtime) files.set(RUNTIME_DATABASE, runtime);
  for (const path of [...STATE_FILES, ...STATE_DIRECTORIES, ...databaseFiles]) await rm(join(root, path), { recursive: true, force: true });
  await writeFiles(root, files);
  await rm(staged, { recursive: true, force: true });
  await rm(join(root, RESTORE_SAVED), { force: true });
  return true;
}

interface Settings {
  folder: string;
  salt: string;
  /** The passphrase's key, protected by the system credential store. The passphrase itself is never saved. */
  key: string;
  lastBackupAt?: string;
}

export function createBackups(options: {
  root: () => string;
  protect: { encrypt(value: string): string; decrypt(value: string): string };
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const settingsFile = () => join(options.root(), "backup-settings.json");
  let settings: Settings | undefined;
  let error: string | undefined;
  let running: Promise<unknown> = Promise.resolve();

  const save = async (next: Settings) => {
    await writeWhole(settingsFile(), JSON.stringify({ version: 1, ...next }));
    settings = next;
  };
  const status = (): BackupStatus => ({
    enabled: Boolean(settings),
    ...(settings && { folder: settings.folder }),
    ...(settings?.lastBackupAt && { lastBackupAt: settings.lastBackupAt }),
    ...(error && { error }),
  });

  /** One at a time, so a manual backup and the daily one never prune each other. */
  function exclusive<T>(work: () => Promise<T>) {
    const job = running.then(work);
    running = job.catch(() => {});
    return job;
  }

  async function write() {
    if (!settings) throw new Error("Turn on backups first.");
    const { folder, salt } = settings;
    try {
      const key = Buffer.from(options.protect.decrypt(settings.key), "base64");
      const createdAt = new Date(now()).toISOString();
      const files = await collectState(options.root());
      const sealed = await sealBackup(files, key, Buffer.from(salt, "base64"), createdAt);
      if (sealed.length > MAX_BACKUP) throw new Error("Honeycomb's data is too large to back up. Delete old chats, then try again.");
      await mkdir(folder, { recursive: true });
      // The salt names this set of backups, so another computer's files in the same folder are never pruned.
      const prefix = `honeycomb-${Buffer.from(salt, "base64").toString("hex").slice(0, 8)}-`;
      const path = join(folder, `${prefix}${createdAt.slice(0, 19).replace(/:/g, "")}.hcbackup`);
      await writeWhole(path, sealed);
      const check = await openBackup(await readFile(path), { key });
      if (check.files.size !== files.size) throw new Error("The new backup could not be read back.");
      const old = (await readdir(folder)).filter((name) => name.startsWith(prefix) && /^\d{4}-\d\d-\d\dT\d{6}\.hcbackup$/.test(name.slice(prefix.length)))
        .sort().slice(0, -KEEP);
      for (const name of old) await rm(join(folder, name), { force: true });
      await save({ ...settings, lastBackupAt: createdAt });
      error = undefined;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      throw cause;
    }
    return status();
  }

  return {
    status,
    async load() {
      try {
        const saved = asRecord(JSON.parse(await readFile(settingsFile(), "utf8")));
        if (typeof saved?.folder !== "string" || typeof saved.salt !== "string" || typeof saved.key !== "string") {
          throw new Error("Invalid backup settings.");
        }
        settings = { folder: saved.folder, salt: saved.salt, key: saved.key,
          ...(typeof saved.lastBackupAt === "string" && { lastBackupAt: saved.lastBackupAt }) };
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
        error = "Backup settings could not be read. Turn on backups again.";
        throw cause;
      }
    },
    enable: (folder: string, passphrase: unknown) => exclusive(async () => {
      const secret = requireBackupPassphrase(passphrase);
      const inside = relative(resolve(options.root()), resolve(folder));
      if (!inside.startsWith("..") && !isAbsolute(inside)) throw new Error("Choose a folder outside Honeycomb's own data folder.");
      const salt = randomBytes(SALT);
      const key = await deriveKey(secret, salt);
      const previous = settings;
      await save({ folder, salt: salt.toString("base64"), key: options.protect.encrypt(key.toString("base64")) });
      try {
        return await write();
      } catch (cause) {
        // Backups are on only once one has worked.
        if (previous) await save(previous);
        else {
          settings = undefined;
          await rm(settingsFile(), { force: true });
        }
        throw cause;
      }
    }),
    run: () => exclusive(write),
    /** Makes today's backup if it is due. */
    runIfDue: () => exclusive(async () => {
      const last = Date.parse(settings?.lastBackupAt ?? "");
      if (!settings || now() - last < DAY && now() >= last) return;
      await write();
    }),
    /** Existing backup files are kept. */
    disable: () => exclusive(async () => {
      await rm(settingsFile(), { force: true });
      settings = undefined;
      error = undefined;
      return status();
    }),
    async read(path: string, passphrase: unknown) {
      if (typeof passphrase !== "string" || !passphrase || passphrase.length > 1_000) throw new Error("Enter the backup's passphrase.");
      if ((await stat(path)).size > MAX_BACKUP) throw new Error("This file is too large to be a Honeycomb backup.");
      return openBackup(await readFile(path), { passphrase });
    },
  };
}

/** Every table except credentials, as plain rows. */
async function readRuntime(root: string) {
  const source = join(root, RUNTIME_DATABASE);
  if (!await exists(source)) return undefined;
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(source);
  try {
    database.exec("PRAGMA busy_timeout = 5000;");
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'credentials'").all();
    return Object.fromEntries(tables.map(({ name }) => [String(name), database.prepare(`SELECT * FROM "${String(name)}"`).all()]));
  } finally {
    database.close();
  }
}

/** Removes keys that were pasted into a chat or printed by an agent. */
function withoutKeys(value: unknown): unknown {
  if (typeof value === "string") return redactKeys(value);
  if (Array.isArray(value)) return value.map(withoutKeys);
  const record = asRecord(value);
  return record ? Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, withoutKeys(entry)])) : value;
}

/** One readable file with everything Honeycomb has saved. API keys and access tokens are left out. */
export async function exportState(root: string, exportedAt: string) {
  const data: Record<string, unknown> = {};
  for (const [path, value] of await collectFiles(root)) {
    const text = value.toString("utf8");
    let parsed: unknown = text;
    if (path.endsWith(".json")) try { parsed = JSON.parse(text); } catch { /* Kept as text. */ }
    if (path === "chat-connections.json") {
      const profiles = asRecord(parsed)?.profiles;
      parsed = Array.isArray(profiles) ? profiles.map((profile) => ({ ...asRecord(profile), encryptedKey: undefined })) : undefined;
    }
    data[path] = parsed;
  }
  const backgroundRuns = await readRuntime(root);
  if (backgroundRuns) data.backgroundRuns = backgroundRuns;
  return JSON.stringify({ format: "honeycomb-export", version: 1, exportedAt, data: withoutKeys(data) }, null, 2);
}
