#!/usr/bin/env node
/**
 * Personal backup, verify and isolated restore for Honeycomb app data (PERS-1 / PERS-2).
 *
 * This script is self-contained and uses only Node built-ins. It never changes the live app-data
 * folder. `restore` always writes to a separate empty target and refuses the live data folder.
 *
 * Usage:
 *   node scripts/personal-backup.mjs backup  --data-dir <dir> --out <new-backup-dir>
 *   node scripts/personal-backup.mjs verify  --backup <backup-dir>
 *   node scripts/personal-backup.mjs restore --backup <backup-dir> --to <empty-isolated-dir> [--data-dir <live-data-dir>]
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const BACKUP_FORMAT = "honeycomb-backup";
export const BACKUP_VERSION = 1;

/** Keep this list in step with CLI_PROVIDER_IDS in src/shared/contracts.ts. */
export const CLI_PROVIDER_IDS = [
  "codex", "opencode", "claude", "antigravity", "github-copilot", "freecode", "kilo", "kiro",
  "codebuddy", "junie", "cline", "darce", "cursor", "devin", "vibe", "omi", "alysis", "clixad",
  "hermes", "nous",
];

/** Top-level app-data files owned by the desktop app. All are optional. */
export const STATE_FILES = [
  "workspace.json", "checkpoints.json", "chat-connections.json", "commit-settings.json",
  "agent-runs.json", "usage-ledger.json", "usage-journal.jsonl", "workflow-runs.json",
  "smart-runs.json", "smart-settings.json", "kilo-free-only.json",
  ...CLI_PROVIDER_IDS.map((id) => `${id}-model`),
];

/** App-data directories with user state. worktrees is copied as plain files. */
export const DATA_DIRECTORIES = ["workflows", "agent-graphs", "usage-backups", "worktrees"];

/** Runtime files that are small, safe configuration/state and worth keeping. */
export const RUNTIME_FILES = ["config.json", "runtime.version"];

/** Runtime directories worth keeping. runtime/worktrees holds runtime edit worktrees. */
export const RUNTIME_DIRECTORIES = ["worktrees"];

/** Known app-data content that is intentionally not included. */
export const EXCLUDED_ITEMS = [
  { path: "runtime/owner-token", reason: "Runtime owner credential. Excluded so the backup holds no plaintext token; the runtime issues a new token after restore." },
  { path: "runtime/runtime.json", reason: "Runtime process state (PID and endpoint)." },
  { path: "runtime/runtime.owner", reason: "Runtime owner lock." },
  { path: "runtime/runtime-start.cmd", reason: "Generated launcher script." },
  { path: "runtime/runtime.log", reason: "Log file. May contain local paths and run identifiers." },
  { path: "runtime/runtime-start.log", reason: "Log file." },
  { path: "runtime/runtime.db-wal, runtime/runtime.db-shm, runtime/runtime.db-journal", reason: "Live database side files. runtime.db is snapshotted with SQLite instead." },
  { path: "connectors/", reason: "Managed connector installs (npm, Python/uv, OpenCode) and setup working folders. Reinstall with connector setup." },
  { path: "Partitions/, Cache/, Code Cache/, GPUCache/, DawnCache/, ShaderCache/, Local Storage/, Session Storage/, Preferences, Local State, Cookies", reason: "Electron browser profile and caches, including Copilot Web sign-in. Sign in again after restore." },
  { path: "*.tmp, *.pending, factory-reset.pending", reason: "Incomplete writes and transient markers." },
];

export const SENSITIVE_NOTES = [
  "Chat history, prompts, replies, workflow goals and results may contain private content. Treat backups as sensitive.",
  "chat-connections.json stores API keys encrypted with Electron safeStorage (Windows DPAPI). A restored key may need to be entered again on another Windows account or machine.",
  "usage-journal.jsonl, usage-ledger.json and usage-backups/ contain usage history and may reveal account and model use.",
  "worktrees/ and runtime/worktrees/ contain copied project source code and uncommitted edits. Their Git links point to the original project repositories.",
  "Tokens, API keys, encrypted blobs and the runtime owner token are excluded or kept out of diagnostics. Review a backup before sharing it.",
];

export const PROJECT_NOTES = [
  "Project folders and their Git repositories are outside the app-data folder and are not included. The Documents folder inside a project is a project folder: back it up with the project.",
  "CLI sign-in state (for example Codex, Claude or OpenCode account files in your user profile) is outside the app-data folder and is not included. Sign in again where needed.",
  "Connector managed installs under connectors/ are excluded and can be reinstalled through connector setup.",
];

const TRANSIENT_NAME = /(?:\.tmp$|\.pending$|\.db-wal$|\.db-shm$|\.db-journal$|^Thumbs\.db$|^\.DS_Store$)/i;

/** Default app-data folder, matching Electron app.getPath("userData") on each platform. */
export function defaultDataDir(env = process.env, platform = process.platform, home = homedir()) {
  if (env.HONEYCOMB_DATA_DIR) return env.HONEYCOMB_DATA_DIR;
  if (platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), "Honeycomb");
  if (platform === "darwin") return join(home, "Library", "Application Support", "Honeycomb");
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "Honeycomb");
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace the current user's home folder prefix with <home>. Other paths are kept. */
export function redactHomePath(value, home = homedir()) {
  if (typeof value !== "string" || !home) return value;
  const candidates = [...new Set([home, home.replaceAll("\\", "/"), home.replaceAll("/", "\\")])].filter(Boolean);
  let output = value;
  for (const candidate of candidates) {
    output = output.replace(new RegExp(escapeRegExp(candidate), process.platform === "win32" ? "gi" : "g"), "<home>");
  }
  return output;
}

export function isSafeRelativePath(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.includes("\0")) return false;
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
  return value.split("/").every((part) => part && part !== "." && part !== "..");
}

function normalizeForCompare(path) {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function samePath(left, right) {
  return normalizeForCompare(left) === normalizeForCompare(right);
}

function isInside(parent, child) {
  const p = normalizeForCompare(parent);
  const c = normalizeForCompare(child);
  return c.length > p.length && c.startsWith(p) && c[p.length] === sep;
}

export async function sha256File(file) {
  const hash = createHash("sha256");
  const { createReadStream } = await import("node:fs");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Run SQLite's integrity check on a database file without changing it. */
export async function checkSqliteIntegrity(databasePath) {
  const { DatabaseSync } = await import("node:sqlite");
  let database;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
    const rows = database.prepare("PRAGMA integrity_check").all();
    const messages = rows.map((row) => String(Object.values(row)[0] ?? ""));
    return { ok: messages.length === 1 && messages[0].toLowerCase() === "ok", detail: messages.join("; ") || "no result" };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    try { database?.close(); } catch { /* Already closed. */ }
  }
}

/** Make a consistent snapshot of a possibly open database using VACUUM INTO. */
export async function snapshotRuntimeDatabase(sourcePath, targetPath) {
  const { DatabaseSync } = await import("node:sqlite");
  await mkdir(dirname(targetPath), { recursive: true });
  const database = new DatabaseSync(sourcePath);
  try {
    database.exec("PRAGMA busy_timeout = 5000;");
    const escaped = targetPath.replaceAll("'", "''");
    database.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    database.close();
  }
  const integrity = await checkSqliteIntegrity(targetPath);
  if (!integrity.ok) throw new Error(`The runtime database snapshot failed the integrity check: ${integrity.detail}`);
}

async function copyOptionalFile(sourceRoot, relativePath, outputDataRoot, files, missing) {
  if (!isSafeRelativePath(relativePath)) throw new Error(`Refusing unsafe inventory path: ${relativePath}`);
  const source = join(sourceRoot, ...relativePath.split("/"));
  let info;
  try {
    info = await lstat(source);
  } catch (error) {
    if (error.code === "ENOENT") { missing.push(relativePath); return; }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    missing.push(relativePath);
    return;
  }
  const target = join(outputDataRoot, ...relativePath.split("/"));
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
  const copied = await stat(target);
  files.push({ path: relativePath, kind: "file", bytes: copied.size, sha256: await sha256File(target) });
}

async function copyTree(sourceRoot, relativeDir, outputDataRoot, files, missing, excluded, { skipTransient, skipDirectories = [] }) {
  if (!isSafeRelativePath(relativeDir)) throw new Error(`Refusing unsafe inventory path: ${relativeDir}`);
  const source = join(sourceRoot, ...relativeDir.split("/"));
  let info;
  try {
    info = await lstat(source);
  } catch (error) {
    if (error.code === "ENOENT") { missing.push(relativeDir); return; }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    excluded.push({ path: relativeDir, reason: "Not a regular directory; skipped." });
    return;
  }
  const skipped = new Set(skipDirectories.map((name) => name.toLowerCase()));

  async function walk(currentSource, relativeCurrent) {
    const entries = await readdir(currentSource, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = `${relativeCurrent}/${entry.name}`;
      if (skipTransient && TRANSIENT_NAME.test(entry.name)) {
        excluded.push({ path: relativePath, reason: "Transient file or incomplete write." });
        continue;
      }
      if (skipped.has(entry.name.toLowerCase())) {
        excluded.push({ path: relativePath, reason: "Dependency or cache folder inside a worktree; skipped." });
        continue;
      }
      const sourcePath = join(currentSource, entry.name);
      const entryInfo = await lstat(sourcePath);
      if (entryInfo.isSymbolicLink()) {
        excluded.push({ path: relativePath, reason: "Symbolic link or junction; not followed." });
        continue;
      }
      if (entryInfo.isDirectory()) {
        await walk(sourcePath, relativePath);
        continue;
      }
      if (!entryInfo.isFile()) {
        excluded.push({ path: relativePath, reason: "Not a regular file." });
        continue;
      }
      const target = join(outputDataRoot, ...relativePath.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await copyFile(sourcePath, target);
      const copied = await stat(target);
      files.push({ path: relativePath, kind: "file", bytes: copied.size, sha256: await sha256File(target) });
    }
  }

  await walk(source, relativeDir);
}

async function ensureEmptyOutputDirectory(outDir) {
  let info;
  try {
    info = await lstat(outDir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await mkdir(outDir, { recursive: true });
    return;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("The backup output path exists and is not a regular directory.");
  const entries = await readdir(outDir);
  if (entries.length > 0) throw new Error("The backup output directory is not empty. Choose a new path so an older backup is not mixed or overwritten.");
}

export async function loadManifest(backupDir) {
  const file = join(resolve(backupDir), "manifest.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  if (!manifest || manifest.format !== BACKUP_FORMAT) throw new Error("This folder does not hold a Honeycomb personal backup manifest.");
  if (manifest.version !== BACKUP_VERSION) throw new Error(`Unsupported backup manifest version: ${String(manifest.version)}.`);
  if (!Array.isArray(manifest.files)) throw new Error("The backup manifest has no file list.");
  return manifest;
}

async function listRelativeFiles(root) {
  const found = [];
  async function walk(directory, prefix) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(directory, entry.name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) { found.push(relativePath); continue; }
      if (info.isDirectory()) await walk(full, relativePath);
      else found.push(relativePath);
    }
  }
  await walk(root, "");
  return found;
}

/**
 * Back up the completed app-data inventory into a new directory.
 * The runtime database is snapshotted, not copied raw. Optional missing files are listed in
 * manifest.missing and do not fail the backup.
 */
export async function backupAppData({ dataDir, outDir, now = new Date() } = {}) {
  if (typeof dataDir !== "string" || !dataDir.trim()) throw new Error("backup needs --data-dir.");
  if (typeof outDir !== "string" || !outDir.trim()) throw new Error("backup needs --out.");
  const sourceRoot = resolve(dataDir);
  const outputRoot = resolve(outDir);
  let sourceInfo;
  try {
    sourceInfo = await lstat(sourceRoot);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`The app-data folder does not exist: ${sourceRoot}`);
    throw error;
  }
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) throw new Error("The app-data path is not a regular directory.");
  if (samePath(sourceRoot, outputRoot) || isInside(sourceRoot, outputRoot)) {
    throw new Error("The backup output must be outside the app-data folder.");
  }
  await ensureEmptyOutputDirectory(outputRoot);
  const outputDataRoot = join(outputRoot, "data");
  await mkdir(outputDataRoot, { recursive: true });

  const files = [];
  const missing = [];
  const excluded = EXCLUDED_ITEMS.map((item) => ({ ...item }));

  for (const relativePath of STATE_FILES) {
    await copyOptionalFile(sourceRoot, relativePath, outputDataRoot, files, missing);
  }
  for (const relativeDir of DATA_DIRECTORIES) {
    const isWorktrees = relativeDir === "worktrees";
    await copyTree(sourceRoot, relativeDir, outputDataRoot, files, missing, excluded, {
      skipTransient: !isWorktrees,
      skipDirectories: isWorktrees ? ["node_modules"] : [],
    });
  }

  let sqlite;
  const databaseSource = "runtime/runtime.db";
  const databaseRelative = "runtime/runtime.db";
  const databasePath = join(sourceRoot, "runtime", "runtime.db");
  let databaseInfo;
  try {
    databaseInfo = await lstat(databasePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (databaseInfo && databaseInfo.isFile() && !databaseInfo.isSymbolicLink()) {
    const target = join(outputDataRoot, ...databaseRelative.split("/"));
    await snapshotRuntimeDatabase(databasePath, target);
    const copied = await stat(target);
    const sha256 = await sha256File(target);
    files.push({ path: databaseRelative, kind: "sqlite-snapshot", bytes: copied.size, sha256 });
    sqlite = { source: databaseSource, snapshot: databaseRelative, integrity: "ok", bytes: copied.size, sha256 };
  } else {
    missing.push(databaseSource);
  }

  for (const relativePath of RUNTIME_FILES) {
    await copyOptionalFile(sourceRoot, `runtime/${relativePath}`, outputDataRoot, files, missing);
  }
  for (const relativeDir of RUNTIME_DIRECTORIES) {
    await copyTree(sourceRoot, `runtime/${relativeDir}`, outputDataRoot, files, missing, excluded, {
      skipTransient: true,
      skipDirectories: ["node_modules"],
    });
  }
  // Known runtime side files are listed in excluded rules, not copied.
  files.sort((left, right) => left.path.localeCompare(right.path));

  const manifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: now.toISOString(),
    source: redactHomePath(sourceRoot),
    fileCount: files.length,
    totalBytes: files.reduce((sum, entry) => sum + entry.bytes, 0),
    files,
    missing: missing.sort(),
    excluded,
    sensitive: SENSITIVE_NOTES,
    notes: PROJECT_NOTES,
    ...(sqlite ? { sqlite } : {}),
  };
  await writeFile(join(outputRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

  const verification = await verifyBackup(outputRoot);
  if (!verification.ok) throw new Error(`The new backup failed its own verification: ${verification.errors.join(" ")}`);
  return { ok: true, backupDir: outputRoot, manifest, verification };
}

/** Check a backup folder: manifest entries, sizes, SHA-256 hashes, extra files and SQLite integrity. */
export async function verifyBackup(backupDir) {
  const root = resolve(backupDir);
  const errors = [];
  let manifest;
  try {
    manifest = await loadManifest(root);
  } catch (error) {
    return { ok: false, backupDir: root, filesChecked: 0, database: { present: false }, errors: [error instanceof Error ? error.message : String(error)] };
  }
  const dataRoot = join(root, "data");
  const listed = new Set();
  for (const entry of manifest.files) {
    if (!entry || !isSafeRelativePath(entry.path)) {
      errors.push(`Unsafe or invalid manifest path: ${String(entry?.path)}`);
      continue;
    }
    if (listed.has(entry.path)) {
      errors.push(`${entry.path}: listed more than once in the manifest.`);
      continue;
    }
    listed.add(entry.path);
    const file = join(dataRoot, ...entry.path.split("/"));
    try {
      const info = await stat(file);
      if (!info.isFile()) { errors.push(`${entry.path}: not a regular file.`); continue; }
      if (typeof entry.bytes === "number" && info.size !== entry.bytes) {
        errors.push(`${entry.path}: size mismatch (manifest ${entry.bytes}, file ${info.size}).`);
      }
      if (typeof entry.sha256 !== "string" || entry.sha256.length !== 64) {
        errors.push(`${entry.path}: manifest has no SHA-256 hash.`);
      } else {
        const hash = await sha256File(file);
        if (hash !== entry.sha256) errors.push(`${entry.path}: SHA-256 mismatch.`);
      }
    } catch (error) {
      errors.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (existsSync(dataRoot)) {
    for (const relativePath of await listRelativeFiles(dataRoot)) {
      if (!listed.has(relativePath)) errors.push(`${relativePath}: file is not listed in the manifest.`);
    }
  } else if (listed.size > 0) {
    errors.push("The backup has no data folder.");
  }

  let database = { present: false };
  if (manifest.sqlite) {
    if (!isSafeRelativePath(manifest.sqlite.snapshot)) {
      errors.push("The manifest has an unsafe database snapshot path.");
    } else {
      const snapshot = join(dataRoot, ...manifest.sqlite.snapshot.split("/"));
      const integrity = await checkSqliteIntegrity(snapshot);
      database = {
        present: true,
        snapshot: manifest.sqlite.snapshot,
        integrity: integrity.ok ? "ok" : "failed",
        detail: integrity.detail,
      };
      if (!integrity.ok) errors.push(`${manifest.sqlite.snapshot}: SQLite integrity check failed: ${integrity.detail}`);
    }
  }
  return {
    ok: errors.length === 0,
    format: manifest.format,
    version: manifest.version,
    backupDir: root,
    createdAt: manifest.createdAt,
    filesChecked: listed.size,
    database,
    errors,
  };
}

/**
 * Restore a verified backup into a new or empty directory outside the live data folder.
 * Refuses the live data folder, any path inside it, and any non-empty target.
 */
export async function restoreBackup({ backupDir, toDir, liveDataDir, now = new Date() } = {}) {
  if (typeof backupDir !== "string" || !backupDir.trim()) throw new Error("restore needs --backup.");
  if (typeof toDir !== "string" || !toDir.trim()) throw new Error("restore needs --to (an empty isolated directory).");
  const backupRoot = resolve(backupDir);
  const target = resolve(toDir);
  const live = resolve(liveDataDir ?? defaultDataDir());
  if (samePath(target, live) || isInside(live, target) || isInside(target, live)) {
    throw new Error("Refusing to restore into the live Honeycomb data folder or a path inside or around it. Choose an isolated empty directory.");
  }
  if (samePath(target, backupRoot) || isInside(backupRoot, target) || isInside(target, backupRoot)) {
    throw new Error("Refusing to restore into the backup folder itself. Choose an isolated empty directory.");
  }
  let targetInfo;
  try {
    targetInfo = await lstat(target);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (targetInfo) {
    if (targetInfo.isSymbolicLink() || !targetInfo.isDirectory()) throw new Error("The restore target exists and is not a regular directory.");
    const entries = await readdir(target);
    if (entries.length > 0) throw new Error("The restore target is not empty. Choose a new path or an empty directory.");
  }

  const verification = await verifyBackup(backupRoot);
  if (!verification.ok) throw new Error(`The backup failed verification: ${verification.errors.join(" ")}`);
  const manifest = await loadManifest(backupRoot);
  const dataRoot = join(backupRoot, "data");
  await mkdir(target, { recursive: true });

  let bytes = 0;
  for (const entry of manifest.files) {
    const source = join(dataRoot, ...entry.path.split("/"));
    const destination = join(target, ...entry.path.split("/"));
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
    if (await sha256File(destination) !== entry.sha256) throw new Error(`Restore verification failed for ${entry.path}.`);
    bytes += (await stat(destination)).size;
  }

  let database = { present: false };
  if (manifest.sqlite?.snapshot) {
    const restoredDatabase = join(target, ...manifest.sqlite.snapshot.split("/"));
    const integrity = await checkSqliteIntegrity(restoredDatabase);
    if (!integrity.ok) throw new Error(`The restored runtime database failed its integrity check: ${integrity.detail}`);
    database = { present: true, snapshot: manifest.sqlite.snapshot, integrity: "ok" };
  }

  return {
    ok: true,
    restoredTo: target,
    filesRestored: manifest.files.length,
    bytes,
    database,
    checkedAt: now.toISOString(),
    note: "The restored copy is isolated. Move or copy it into place only while Honeycomb and the runtime are stopped.",
  };
}

function parseOptions(args, allowed) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") { options.help = true; continue; }
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const name = arg.slice(2);
    if (!allowed.includes(name)) throw new Error(`Unknown option: ${arg}`);
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Option --${name} needs a value.`);
    options[name] = value;
    index++;
  }
  return options;
}

const USAGE = `Honeycomb personal backup

Commands:
  backup  --data-dir <dir> --out <new-backup-dir>
  verify  --backup <backup-dir>
  restore --backup <backup-dir> --to <empty-isolated-dir> [--data-dir <live-data-dir>]

Options:
  --data-dir  App-data folder. Default: ${defaultDataDir()}
              For restore, this is the live data folder that restore refuses to overwrite.
  --out       New backup folder. Must be empty or absent, and outside the app-data folder.
  --backup    Backup folder that holds manifest.json.
  --to        Empty isolated folder for restore. It is verified after copying.

The backup includes settings, chats, workflows, graphs, usage journal and backups, chat connections,
checkpoints, runtime config, a consistent SQLite snapshot of runtime.db, and worktrees under the
app-data folder. Logs, locks, tokens, connector installs, browser data and project folders are
excluded. Run with Node 22.12 or newer. Nothing is uploaded.`;
async function main(argv = process.argv.slice(2)) {
  const command = argv[0];
  if (!command || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (command === "backup") {
    const options = parseOptions(argv.slice(1), ["data-dir", "out"]);
    if (options.help) { process.stdout.write(`${USAGE}\n`); return 0; }
    if (!options.out) throw new Error("backup needs --out <new-backup-dir>.");
    const result = await backupAppData({ dataDir: options["data-dir"] ?? defaultDataDir(), outDir: options.out });
    process.stdout.write(`${JSON.stringify({ ok: result.ok, backupDir: result.backupDir, createdAt: result.manifest.createdAt, files: result.manifest.fileCount, bytes: result.manifest.totalBytes, missing: result.manifest.missing.length, database: result.verification.database }, null, 2)}\n`);
    return 0;
  }
  if (command === "verify") {
    const options = parseOptions(argv.slice(1), ["backup"]);
    if (options.help) { process.stdout.write(`${USAGE}\n`); return 0; }
    if (!options.backup) throw new Error("verify needs --backup <backup-dir>.");
    const result = await verifyBackup(options.backup);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (command === "restore") {
    const options = parseOptions(argv.slice(1), ["backup", "to", "data-dir"]);
    if (options.help) { process.stdout.write(`${USAGE}\n`); return 0; }
    if (!options.backup) throw new Error("restore needs --backup <backup-dir>.");
    if (!options.to) throw new Error("restore needs --to <empty-isolated-dir>.");
    const result = await restoreBackup({
      backupDir: options.backup,
      toDir: options.to,
      liveDataDir: options["data-dir"] ?? defaultDataDir(),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  throw new Error(`Unknown command: ${command}. Use backup, verify or restore.`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
