#!/usr/bin/env node
/**
 * On-demand local diagnostics for Honeycomb app data (PERS-4).
 *
 * The report is generated locally, never uploaded, and excludes prompts, replies, run results,
 * project contents, API keys, tokens and encrypted key blobs. Secret-like text is redacted and the
 * user's home folder is shown as <home> unless --show-paths is given.
 *
 * Usage:
 *   node scripts/personal-diagnostics.mjs [--data-dir <dir>] [--format json|md] [--out <file>] [--show-paths]
 */
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { arch, homedir, release, type } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CLI_PROVIDER_IDS, DATA_DIRECTORIES, STATE_FILES, defaultDataDir, redactHomePath,
} from "./personal-backup.mjs";

/** Object keys whose values are always a secret. */
const SECRET_KEY = /^(?:authorization|cookie|set-cookie|api[_-]?key|apikey|.*token.*|.*secret.*|.*password.*|passwd|encrypted[_-]?key|encryptedkey|credential.*|private[_-]?key|.*session.*)$/i;

/** Object keys that can hold private prompts, replies or project content. */
const PRIVATE_KEY = /^(?:prompts?|goals?|results?|result[_-]?json|summary|messages?|content|text|value|reply|replies|drafts?|transcript|history|outputs?|output|acceptance|instructions?|events?|errors?|stderr|stdout)$/i;

/** Mask secret-like text in a string. This handles free text, not just object keys. */
export function redactString(value, { home = homedir(), redactHome = true } = {}) {
  if (typeof value !== "string") return value;
  let output = value;
  output = output.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
  output = output.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  output = output.replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}\b/g, "[REDACTED]");
  output = output.replace(/\bAIza[0-9A-Za-z_-]{12,}\b/g, "[REDACTED]");
  output = output.replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, "[REDACTED]");
  output = output.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED]");
  output = output.replace(
    /\b(api[_-]?key|apikey|token|secret|password|passwd|authorization|encrypted[_-]?key|owner[_-]?token)\b(\s*[:=]\s*)(["']?)[^\s"',;]{4,}\3/gi,
    "$1$2[REDACTED]",
  );
  output = output.replace(/\b[a-f0-9]{64}\b/gi, "[REDACTED]");
  output = output.replace(/\b[A-Za-z0-9+/]{40,}={0,2}\b/g, "[REDACTED]");
  if (redactHome && home) {
    output = redactHomePath(output, home);
    output = output.replace(/[A-Za-z]:\\Users\\[^\\\s/:'"<>|]+/gi, "<home>");
    output = output.replace(/[A-Za-z]:\/Users\/[^/\s:'"<>|]+/gi, "<home>");
  }
  return output;
}

/** Deep-copy a value and replace values of secret-looking keys with [REDACTED]. */
export function redactSecrets(value, options = {}) {
  if (typeof value === "string") return redactString(value, options);
  if (Array.isArray(value)) return value.map((entry) => redactSecrets(entry, options));
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = SECRET_KEY.test(key) ? "[REDACTED]" : redactSecrets(entry, options);
    }
    return output;
  }
  return value;
}

/** Deep-copy a value and remove private prompt, reply, result and content fields. */
export function stripPrivateContent(value) {
  if (Array.isArray(value)) return value.map((entry) => stripPrivateContent(entry));
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, entry] of Object.entries(value)) {
      if (PRIVATE_KEY.test(key)) continue;
      output[key] = stripPrivateContent(entry);
    }
    return output;
  }
  return value;
}

/** Remove private content, then redact secrets and the home folder. Safe to share after review. */
export function sanitizeForSharing(value, options = {}) {
  return redactSecrets(stripPrivateContent(value), options);
}

async function readJsonFile(file) {
  try {
    const text = await readFile(file, "utf8");
    return { exists: true, ok: true, value: JSON.parse(text) };
  } catch (error) {
    if (error instanceof Error && error.code === "ENOENT") return { exists: false, ok: false };
    return { exists: true, ok: false };
  }
}

async function summarizeDirectory(directory, limit = 5000) {
  let files = 0;
  let bytes = 0;
  let truncated = false;
  async function walk(current) {
    if (truncated) return;
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files >= limit) { truncated = true; return; }
      const full = join(current, entry.name);
      const info = await lstat(full).catch(() => undefined);
      if (!info || info.isSymbolicLink()) continue;
      if (info.isDirectory()) await walk(full);
      else if (info.isFile()) { files++; bytes += info.size; }
    }
  }
  await walk(directory);
  return { files, bytes, ...(truncated ? { truncated: true } : {}) };
}

async function describeEntry(root, relativePath, limit) {
  const full = join(root, ...relativePath.split("/"));
  let info;
  try { info = await lstat(full); } catch (error) {
    if (error instanceof Error && error.code === "ENOENT") return { path: relativePath, present: false };
    throw error;
  }
  if (info.isSymbolicLink()) return { path: relativePath, present: true, kind: "link" };
  if (info.isDirectory()) {
    const summary = await summarizeDirectory(full, limit);
    return { path: relativePath, present: true, kind: "directory", ...summary };
  }
  if (info.isFile()) return { path: relativePath, present: true, kind: "file", bytes: info.size };
  return { path: relativePath, present: true, kind: "other" };
}

async function describeInventory(root) {
  const entries = [];
  for (const relativePath of STATE_FILES) entries.push(await describeEntry(root, relativePath));
  for (const relativePath of DATA_DIRECTORIES) entries.push(await describeEntry(root, relativePath, relativePath === "worktrees" ? 20000 : 5000));
  entries.push(await describeEntry(root, "runtime/runtime.db"));
  entries.push(await describeEntry(root, "runtime/config.json"));
  entries.push(await describeEntry(root, "runtime/runtime.version"));
  entries.push(await describeEntry(root, "runtime/worktrees", 20000));
  entries.push(await describeEntry(root, "connectors", 1000));
  return entries;
}

function countBy(values) {
  const output = {};
  for (const value of values) {
    const label = typeof value === "string" && value ? value : "unknown";
    output[label] = (output[label] ?? 0) + 1;
  }
  return output;
}

async function summarizeWorkspace(root) {
  const result = await readJsonFile(join(root, "workspace.json"));
  if (!result.exists) return { present: false };
  if (!result.ok || !result.value || typeof result.value !== "object") return { present: true, readable: false };
  const value = result.value;
  const runs = Array.isArray(value.runs) ? value.runs : [];
  const worktrees = Array.isArray(value.worktrees) ? value.worktrees : [];
  return {
    present: true,
    projectCount: Array.isArray(value.projects) ? value.projects.length : 0,
    chatRunCount: runs.length,
    runsByStatus: countBy(runs.map((run) => run?.status)),
    worktreeRecordCount: worktrees.length,
    worktreesByState: countBy(worktrees.map((worktree) => worktree?.state)),
  };
}

function groupCounts(database, sql) {
  const output = {};
  for (const row of database.prepare(sql).all()) {
    const values = Object.values(row);
    output[String(values[0] ?? "unknown")] = Number(values[1] ?? 0);
  }
  return output;
}

function tableCount(database, table) {
  try {
    const row = database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get();
    return Number(row?.count ?? 0);
  } catch {
    return undefined;
  }
}

async function inspectRuntimeDatabase(root) {
  const databasePath = join(root, "runtime", "runtime.db");
  let info;
  try { info = await lstat(databasePath); } catch (error) {
    if (error instanceof Error && error.code === "ENOENT") return { present: false };
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) return { present: false };
  const result = { present: true, bytes: info.size, integrity: "unknown" };
  const { DatabaseSync } = await import("node:sqlite");
  let database;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
    const check = database.prepare("PRAGMA integrity_check").all().map((row) => String(Object.values(row)[0] ?? ""));
    result.integrity = check.length === 1 && check[0].toLowerCase() === "ok" ? "ok" : "failed";
    if (result.integrity === "ok") {
      const version = database.prepare("PRAGMA user_version").get();
      result.schemaVersion = Number(Object.values(version ?? {})[0] ?? 0);
      const tables = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name)));
      // Counts only. Prompts, goals, results, errors and artifact paths are never read.
      if (tables.has("runs")) result.runsByStatus = groupCounts(database, "SELECT status AS label, COUNT(*) AS count FROM runs GROUP BY status ORDER BY status");
      if (tables.has("assignments")) result.assignmentsByStatus = groupCounts(database, "SELECT status AS label, COUNT(*) AS count FROM assignments GROUP BY status ORDER BY status");
      if (tables.has("attempts")) result.attemptsByStatus = groupCounts(database, "SELECT status AS label, COUNT(*) AS count FROM attempts GROUP BY status ORDER BY status");
      if (tables.has("workers")) result.workersByState = groupCounts(database, "SELECT CASE WHEN revoked = 0 THEN 'active' ELSE 'revoked' END AS label, COUNT(*) AS count FROM workers GROUP BY revoked");
      if (tables.has("route_health")) result.routeHealthByStatus = groupCounts(database, "SELECT status AS label, COUNT(*) AS count FROM route_health GROUP BY status ORDER BY status");
      if (tables.has("artifacts")) result.artifactCount = tableCount(database, "artifacts");
      if (tables.has("run_events")) result.runEventCount = tableCount(database, "run_events");
    }
  } catch (error) {
    result.integrity = "failed";
    result.detail = redactString(error instanceof Error ? error.message : String(error));
  } finally {
    try { database?.close(); } catch { /* Already closed. */ }
  }
  return result;
}

async function summarizeConnectors(root) {
  const result = {};
  const smart = await readJsonFile(join(root, "smart-settings.json"));
  if (!smart.exists) result.smartRouting = { present: false };
  else if (!smart.ok || !smart.value || typeof smart.value !== "object") result.smartRouting = { present: true, readable: false };
  else {
    const value = smart.value;
    result.smartRouting = {
      present: true,
      order: Array.isArray(value.order) ? value.order.filter((entry) => typeof entry === "string") : [],
      disabled: Array.isArray(value.disabled) ? value.disabled.filter((entry) => typeof entry === "string") : [],
      strengths: Array.isArray(value.strengths)
        ? value.strengths.flatMap((entry) => typeof entry?.connector === "string"
          ? [{ connector: entry.connector, model: typeof entry.model === "string" ? entry.model : "", billing: typeof entry.billing === "string" ? entry.billing : "unknown" }]
          : [])
        : [],
      freebuffPolicy: typeof value.freebuff === "string" ? value.freebuff : undefined,
      usageBudgetCount: Array.isArray(value.usageBudgets) ? value.usageBudgets.length : 0,
      allowOverage: typeof value.allowOverage === "boolean" ? value.allowOverage : undefined,
    };
  }

  const connections = await readJsonFile(join(root, "chat-connections.json"));
  if (!connections.exists) result.chatConnections = { present: false };
  else if (!connections.ok || !connections.value || typeof connections.value !== "object") result.chatConnections = { present: true, readable: false };
  else {
    const profiles = Array.isArray(connections.value.profiles) ? connections.value.profiles : [];
    result.chatConnections = {
      present: true,
      count: profiles.length,
      presets: [...new Set(profiles.map((profile) => typeof profile?.preset === "string" ? profile.preset : "unknown"))],
      encryptedKeyCount: profiles.filter((profile) => typeof profile?.encryptedKey === "string" && profile.encryptedKey.length > 0).length,
    };
  }

  const runtimeConfig = await readJsonFile(join(root, "runtime", "config.json"));
  if (!runtimeConfig.exists) result.runtimeConfig = { present: false };
  else if (!runtimeConfig.ok || !runtimeConfig.value || typeof runtimeConfig.value !== "object") result.runtimeConfig = { present: true, readable: false };
  else {
    const value = runtimeConfig.value;
    const connectors = Array.isArray(value.connectors) ? value.connectors : [];
    result.runtimeConfig = {
      present: true,
      revision: typeof value.revision === "number" ? value.revision : undefined,
      connectorCount: connectors.length,
      connectors: connectors.flatMap((entry) => typeof entry?.connector === "string"
        ? [{ connector: entry.connector, modelCount: Array.isArray(entry.models) ? entry.models.length : 0, edit: entry.edit === true, coordinate: entry.coordinate !== false }]
        : []),
      allowedProjectCount: Array.isArray(value.allowedProjects) ? value.allowedProjects.length : 0,
      coordinatorRouteCount: Array.isArray(value.coordinatorRoutes) ? value.coordinatorRoutes.length : 0,
      workerRouteCount: Array.isArray(value.workerRoutes) ? value.workerRoutes.length : 0,
      maxConcurrentAssignments: typeof value.maxConcurrentAssignments === "number" ? value.maxConcurrentAssignments : undefined,
      maxAttemptsPerAssignment: typeof value.maxAttemptsPerAssignment === "number" ? value.maxAttemptsPerAssignment : undefined,
    };
  }

  const modelSelectionFiles = [];
  for (const id of CLI_PROVIDER_IDS) {
    try {
      const info = await lstat(join(root, `${id}-model`));
      if (info.isFile()) modelSelectionFiles.push(id);
    } catch { /* Absent is normal. */ }
  }
  result.modelSelectionFiles = modelSelectionFiles;
  const kilo = await readJsonFile(join(root, "kilo-free-only.json"));
  result.kiloFreeOnly = kilo.exists && kilo.ok ? kilo.value !== false : undefined;
  result.versionNote = "Connector CLI versions are not probed by this offline script. Open Connectors and refresh detection to renew versions and availability.";
  return result;
}

async function inspectLogs(root) {
  const logs = [];
  for (const [relativePath, kind] of [["runtime/runtime.log", "runtime"], ["runtime/runtime-start.log", "runtime-start"]]) {
    const full = join(root, ...relativePath.split("/"));
    let info;
    try { info = await lstat(full); } catch { continue; }
    if (!info.isFile() || info.isSymbolicLink()) continue;
    let errorLineCount = 0;
    try {
      const text = await readFile(full, "utf8");
      for (const line of text.slice(-128 * 1024).split(/\r?\n/)) {
        if (/\b(error|failed|failure|fatal|exception|interrupted)\b/i.test(line)) errorLineCount++;
      }
    } catch { /* The file name and size are still useful. */ }
    logs.push({ path: relativePath, kind, bytes: info.size, modifiedAt: info.mtime.toISOString(), errorLineCount });
  }
  return logs;
}

async function listNames(directory, pattern) {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && pattern.test(entry.name)).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

async function buildHints(root, { dataDirPresent, runtime, workspace, logs }) {
  const hints = [];
  if (!dataDirPresent) {
    hints.push("The app-data folder was not found. If Honeycomb uses another location, pass --data-dir.");
    return hints;
  }
  const database = runtime.database;
  if (database.present && database.integrity !== "ok") {
    hints.push("runtime.db did not pass integrity_check. Stop the runtime, keep a copy, and restore runtime.db from a verified backup or inspect it with SQLite tools.");
  }
  if (!database.present) hints.push("No runtime database was found. Durable MCP runs have not been used in this data folder, or the file was removed.");
  const interrupted = (database.runsByStatus?.interrupted ?? 0) + (workspace.runsByStatus?.interrupted ?? 0);
  if (interrupted > 0) {
    hints.push(`${interrupted} interrupted run(s) are recorded. Interrupted edits are not replayed automatically; inspect the run, then start a new run or continue where supported.`);
  }
  for (const log of logs) {
    if (log.errorLineCount > 0) hints.push(`${log.path} has ${log.errorLineCount} error-like line(s) in its last 128 KB. Open the log locally to inspect it.`);
  }
  const corrupt = await listNames(join(root, "usage-backups"), /^corrupt-.*\.jsonl$/);
  if (corrupt.length > 0) hints.push(`${corrupt.length} quarantined usage journal file(s) exist in usage-backups/. The usage store keeps valid records and preserves unreadable lines there.`);
  const leftovers = [];
  for (const relativePath of ["", "workflows", "agent-graphs/definitions", "agent-graphs/layouts", "agent-graphs/views", "agent-graphs/executions"]) {
    const directory = relativePath ? join(root, ...relativePath.split("/")) : root;
    for (const name of await listNames(directory, /\.(?:tmp|pending)$/i)) leftovers.push(relativePath ? `${relativePath}/${name}` : name);
  }
  if (leftovers.length > 0) hints.push(`${leftovers.length} leftover temporary file(s) exist (for example ${leftovers.slice(0, 3).join(", ")}). An interrupted write can leave them; check the main file before deleting.`);
  if (existsSync(join(root, "factory-reset.pending"))) hints.push("A factory-reset marker is pending. On the next start, Honeycomb finishes the reset before it opens saved state.");
  if (database.present && database.integrity === "ok" && (database.routeHealthByStatus?.["auth-required"] ?? 0) > 0) {
    hints.push("Some runtime routes are marked auth-required. Sign in to that connector, then refresh Connectors.");
  }
  if ((workspace.worktreesByState?.active ?? 0) + (workspace.worktreesByState?.kept ?? 0) > 0) {
    hints.push("Saved worktrees exist. They are never removed automatically; review, keep or discard them explicitly.");
  }
  return hints;
}

/** Collect the local diagnostics report. Never uploads and never reads prompts or project files. */
export async function collectDiagnostics({ dataDir, showPaths = false, now = new Date(), packageFile } = {}) {
  const root = resolve(dataDir ?? defaultDataDir());
  const display = (value) => (showPaths ? value : redactHomePath(value));
  let dataDirPresent = false;
  try {
    const info = await lstat(root);
    dataDirPresent = info.isDirectory() && !info.isSymbolicLink();
  } catch { /* Absent folder is reported, not thrown. */ }

  let app = { version: "unknown" };
  try {
    const file = packageFile ?? fileURLToPath(new URL("../package.json", import.meta.url));
    const pkg = JSON.parse(await readFile(file, "utf8"));
    app = {
      name: typeof pkg.name === "string" ? pkg.name : undefined,
      productName: typeof pkg.productName === "string" ? pkg.productName : undefined,
      version: typeof pkg.version === "string" ? pkg.version : "unknown",
    };
  } catch { /* Keep the unknown version. */ }

  const inventory = dataDirPresent ? await describeInventory(root) : [];
  const workspace = dataDirPresent ? await summarizeWorkspace(root) : { present: false };
  const database = dataDirPresent ? await inspectRuntimeDatabase(root) : { present: false };
  const runtime = { database };
  const connectors = dataDirPresent ? await summarizeConnectors(root) : { note: "App-data folder not found." };
  const logs = dataDirPresent ? await inspectLogs(root) : [];
  const hints = await buildHints(root, { dataDirPresent, runtime, workspace, logs });

  return {
    format: "honeycomb-diagnostics",
    version: 1,
    generatedAt: now.toISOString(),
    app,
    system: { node: process.version, platform: process.platform, release: release(), arch: arch(), type: type() },
    dataDir: display(root),
    dataDirPresent,
    homePathRedacted: !showPaths,
    workspace,
    inventory,
    runtime,
    connectors,
    logs,
    hints,
    privacy: {
      uploaded: false,
      excludedByDefault: [
        "prompts, replies and chat messages",
        "run results, summaries and errors",
        "project paths and project file contents",
        "API keys, tokens, cookies, encrypted key blobs and runtime owner tokens",
        "connector installs, caches and logs content",
      ],
      redaction: showPaths
        ? "Secret-like values are redacted. Paths are shown because --show-paths was requested."
        : "Secret-like values are redacted and the user home folder is shown as <home>. Use --show-paths to keep full paths.",
    },
  };
}

function formatInventoryRow(entry) {
  const size = entry.kind === "directory" ? `${entry.files} file(s), ${entry.bytes} byte(s)` : entry.present ? `${entry.bytes ?? 0} byte(s)` : "-";
  return `| ${entry.path} | ${entry.present ? "yes" : "no"} | ${entry.kind ?? "-"} | ${size} |`;
}

/** Render a readable Markdown report from a diagnostics object. */
export function renderDiagnosticsMarkdown(diagnostics) {
  const lines = [];
  lines.push("# Honeycomb diagnostics");
  lines.push("");
  lines.push(`Generated: ${diagnostics.generatedAt}`);
  lines.push(`App: ${diagnostics.app.productName ?? diagnostics.app.name ?? "Honeycomb"} ${diagnostics.app.version}`);
  lines.push(`System: Node ${diagnostics.system.node}, ${diagnostics.system.platform} ${diagnostics.system.release} (${diagnostics.system.arch}, ${diagnostics.system.type})`);
  lines.push(`Data folder: ${diagnostics.dataDir}${diagnostics.dataDirPresent ? "" : " (not found)"}`);
  lines.push("");
  lines.push("## Workspace summary");
  lines.push("");
  lines.push(`- Projects: ${diagnostics.workspace.projectCount ?? "n/a"}`);
  lines.push(`- Chat runs: ${diagnostics.workspace.chatRunCount ?? "n/a"}`);
  lines.push(`- Chat run status: ${JSON.stringify(diagnostics.workspace.runsByStatus ?? {})}`);
  lines.push(`- Worktree records: ${diagnostics.workspace.worktreeRecordCount ?? "n/a"}`);
  lines.push(`- Worktree states: ${JSON.stringify(diagnostics.workspace.worktreesByState ?? {})}`);
  lines.push("");
  lines.push("## Inventory");
  lines.push("");
  lines.push("| Path | Present | Kind | Size |");
  lines.push("| --- | --- | --- | --- |");
  for (const entry of diagnostics.inventory) lines.push(formatInventoryRow(entry));
  lines.push("");
  lines.push("## Runtime database");
  lines.push("");
  const database = diagnostics.runtime.database;
  if (!database.present) lines.push("No runtime.db found.");
  else {
    lines.push(`- Integrity: ${database.integrity}`);
    lines.push(`- Bytes: ${database.bytes}`);
    if (database.schemaVersion !== undefined) lines.push(`- Schema version: ${database.schemaVersion}`);
    if (database.runsByStatus) lines.push(`- Runs by status: ${JSON.stringify(database.runsByStatus)}`);
    if (database.assignmentsByStatus) lines.push(`- Assignments by status: ${JSON.stringify(database.assignmentsByStatus)}`);
    if (database.attemptsByStatus) lines.push(`- Attempts by status: ${JSON.stringify(database.attemptsByStatus)}`);
    if (database.workersByState) lines.push(`- Workers: ${JSON.stringify(database.workersByState)}`);
    if (database.routeHealthByStatus) lines.push(`- Route health: ${JSON.stringify(database.routeHealthByStatus)}`);
    if (database.artifactCount !== undefined) lines.push(`- Artifacts (count only): ${database.artifactCount}`);
    if (database.runEventCount !== undefined) lines.push(`- Run events (count only): ${database.runEventCount}`);
    if (database.detail) lines.push(`- Detail: ${database.detail}`);
  }
  lines.push("");
  lines.push("## Connectors and settings");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(diagnostics.connectors, null, 2));
  lines.push("```");
  lines.push("");
  lines.push("## Logs");
  lines.push("");
  if (!diagnostics.logs.length) lines.push("No runtime logs found.");
  for (const log of diagnostics.logs) lines.push(`- ${log.path}: ${log.bytes} byte(s), modified ${log.modifiedAt}, error-like lines: ${log.errorLineCount}`);
  lines.push("");
  lines.push("## Hints");
  lines.push("");
  if (!diagnostics.hints.length) lines.push("- Nothing needs attention.");
  for (const hint of diagnostics.hints) lines.push(`- ${hint}`);
  lines.push("");
  lines.push("## Privacy");
  lines.push("");
  lines.push(`- Uploaded automatically: ${diagnostics.privacy.uploaded ? "yes" : "no"}`);
  lines.push(`- Redaction: ${diagnostics.privacy.redaction}`);
  for (const item of diagnostics.privacy.excludedByDefault) lines.push(`- Excluded by default: ${item}`);
  lines.push("- Review the report before sharing it.");
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function parseOptions(args) {
  const options = { format: "json", showPaths: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") { options.help = true; continue; }
    if (arg === "--show-paths") { options.showPaths = true; continue; }
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const name = arg.slice(2);
    if (!["data-dir", "format", "out"].includes(name)) throw new Error(`Unknown option: ${arg}`);
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Option --${name} needs a value.`);
    options[name] = value;
    index++;
  }
  if (!["json", "md"].includes(options.format)) throw new Error("--format must be json or md.");
  return options;
}

const USAGE = `Honeycomb local diagnostics

Usage:
  node scripts/personal-diagnostics.mjs [--data-dir <dir>] [--format json|md] [--out <file>] [--show-paths]

Options:
  --data-dir   App-data folder. Default: ${defaultDataDir()}
  --format     json (default) or md.
  --out        Write the report to this file instead of stdout. Nothing is uploaded.
  --show-paths Keep full paths. By default the user home folder is shown as <home>.

The report includes app and Node versions, data-folder inventory, runtime.db integrity and
count-only run status, safe connector settings, log names and hints. Prompts, replies, results,
project contents, API keys, tokens and encrypted blobs are excluded or redacted.`;
async function main(argv = process.argv.slice(2)) {
  const options = parseOptions(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const diagnostics = await collectDiagnostics({
    dataDir: options["data-dir"] ?? defaultDataDir(),
    showPaths: options.showPaths,
  });
  const text = options.format === "md" ? renderDiagnosticsMarkdown(diagnostics) : `${JSON.stringify(diagnostics, null, 2)}\n`;
  if (options.out) {
    const target = resolve(options.out);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, { encoding: "utf8", mode: 0o600 });
    process.stdout.write(`Wrote diagnostics report to ${target}\n`);
  } else {
    process.stdout.write(text);
  }
  return 0;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
