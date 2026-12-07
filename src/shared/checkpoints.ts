import type { Run, RunContinuation, RunWorktree } from "./contracts.js";
import type { ContinuationSource } from "./continuation.js";

export const CHECKPOINT_VERSION = 1 as const;
export const CHECKPOINT_KIND = "honeycomb-checkpoint" as const;
export const MAX_CHECKPOINTS = 40;
export const MAX_CHECKPOINT_TEXT = 4_000;
/** Imported checkpoint files are local app data, so they stay far below any useful size. */
export const MAX_CHECKPOINT_FILE = 512 * 1_024;
const MAX_LIST = 30;
const MAX_ITEM = 500;

const QUOTA_ERROR = /rate.?limit|usage limit|too many requests|quota|insufficient credits|free usage limit|\b429\b/i;

export type CheckpointStatus = "active" | "completed" | "failed" | "cancelled" | "interrupted";

export interface CheckpointTest {
  passed: boolean;
  text: string;
}

export interface CheckpointEvent {
  at: string;
  type: string;
  text: string;
}

/**
 * Structured, versioned local task state. Markdown is a readable export of this data,
 * never the source of truth.
 */
export interface Checkpoint {
  version: typeof CHECKPOINT_VERSION;
  id: string;
  sourceRunId: string;
  createdAt: string;
  updatedAt: string;
  status: CheckpointStatus;
  goal: string;
  task: string;
  providerId?: string;
  providerName?: string;
  model?: string;
  project?: { name: string; path: string };
  worktree?: RunWorktree;
  completed: string[];
  decisions: string[];
  changedFiles: string[];
  tests: CheckpointTest[];
  blockers: string[];
  pending: string[];
  lastEvent?: CheckpointEvent;
  /** A limit Honeycomb actually observed. Unknown provider quota is never treated as unlimited. */
  quota?: { observed: true; message: string };
  /** A limit that was still ahead when the task ran, recorded before it was hit. */
  quotaRisk?: CheckpointQuotaRisk;
  continuation?: RunContinuation;
}

export interface CheckpointQuotaRisk {
  remainingPercent: number;
  label: string;
  message: string;
}

function bounded(value: string, limit: number) {
  const text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…` : text;
}

function list(values: readonly string[], limit = MAX_LIST) {
  return values.map((value) => bounded(value, MAX_ITEM)).filter(Boolean).slice(0, limit);
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted]"],
  [/\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{16,}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted]"],
  [/(\b[A-Za-z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|SECRET|PASSWORD|CLIENT[_-]?SECRET)\b\s*[=:]\s*)(["']?)[^\s"',]{4,}\2/gi,
    "$1$2[redacted]$2"],
  [/(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, "$1[redacted]"],
];

/** Removes common credential shapes from text that leaves Honeycomb as an export. */
export function redactSecrets(text: string) {
  let value = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) value = value.replace(pattern, replacement);
  return value;
}

function statusFor(run: Run): CheckpointStatus {
  if (run.status === "running" || run.status === "stopping") return "active";
  return run.status;
}

/** Builds a checkpoint from a live run. No model call is needed to recover this state. */
export function checkpointFromRun(run: Run, goal: string, now = new Date().toISOString()): Checkpoint {
  const messages = run.events.flatMap((event) => event.type === "message" ? [event.text] : []);
  const errors = run.events.flatMap((event) => event.type === "error" ? [event.text] : []);
  const notices = run.events.flatMap((event) => event.type === "notice" ? [event.text] : []);
  const tests = run.events.flatMap((event) => event.type === "test_result"
    ? [{ passed: event.passed, text: bounded(event.text, MAX_ITEM) }] : []);
  const last = run.events.at(-1);
  const files = run.diff?.files ?? [];
  const finalResult = messages.at(-1) ?? "";
  const completed: string[] = [];
  if (run.status === "completed") completed.push(`${run.providerName} completed the run.`);
  if (finalResult) completed.push(`Last result: ${bounded(finalResult.split("\n").find((line) => line.trim()) ?? finalResult, 240)}`);
  if (files.length) completed.push(`${files.length === 1 ? "1 file" : `${files.length} files`} changed in the worktree.`);

  return {
    version: CHECKPOINT_VERSION,
    id: run.id,
    sourceRunId: run.id,
    createdAt: run.startedAt,
    updatedAt: now,
    status: statusFor(run),
    goal: bounded(goal, MAX_CHECKPOINT_TEXT),
    task: bounded(run.prompt, MAX_CHECKPOINT_TEXT),
    providerId: run.providerId,
    providerName: run.providerName,
    ...(run.modelOverride || run.model ? { model: run.modelOverride || run.model } : {}),
    ...(run.folder ? { project: { name: run.folder.name, path: run.folder.path } } : {}),
    ...(run.worktree ? { worktree: { ...run.worktree } } : {}),
    completed: list(completed),
    decisions: list(notices),
    changedFiles: list(files.map((file) => `${file.status} ${file.path}`)),
    tests,
    blockers: list(errors),
    pending: run.status === "completed"
      ? []
      : ["Review the partial changes, then continue the remaining work with an available connector."],
    ...(last ? { lastEvent: { at: last.at, type: last.type, text: bounded("text" in last ? last.text : "", 400) } } : {}),
    ...(errors.some((text) => QUOTA_ERROR.test(text))
      ? { quota: { observed: true as const, message: bounded(errors.find((text) => QUOTA_ERROR.test(text)) ?? "", 300) } }
      : {}),
    ...(run.continuedFrom ? { continuation: { ...run.continuedFrom } } : {}),
  };
}

/** Adapts a checkpoint to the same bounded packet used for cross-provider continuation. */
export function checkpointContinuationSource(checkpoint: Checkpoint): ContinuationSource {
  return {
    providerName: checkpoint.providerName ?? "Another connector",
    status: checkpoint.status === "interrupted" || checkpoint.status === "active" ? "failed" : checkpoint.status,
    goal: checkpoint.goal,
    subtask: checkpoint.task,
    result: checkpoint.completed.join("\n"),
    changedFiles: checkpoint.changedFiles,
    tests: checkpoint.tests,
    branch: checkpoint.worktree?.branch ?? "",
    baseCommit: checkpoint.worktree?.baseCommit ?? "",
    worktreePath: checkpoint.worktree?.path ?? "",
    fileCount: checkpoint.changedFiles.length,
  };
}

/** Human-readable handoff that works without a functioning model. */
export function checkpointMarkdown(checkpoint: Checkpoint) {
  const lines = [
    `# Handoff: ${bounded(checkpoint.task.split("\n")[0] ?? checkpoint.task, 120) || "Honeycomb task"}`,
    "",
    `- Status: ${checkpoint.status}`,
    `- Connector: ${checkpoint.providerName ?? "Unknown"}${checkpoint.model ? ` · ${checkpoint.model}` : ""}`,
    `- Project: ${checkpoint.project?.path ?? "None"}`,
    `- Worktree: ${checkpoint.worktree ? `${checkpoint.worktree.branch} at ${checkpoint.worktree.baseCommit.slice(0, 10)}` : "None"}`,
    `- Worktree path: ${checkpoint.worktree?.path ?? "None"}`,
    `- Updated: ${checkpoint.updatedAt}`,
    "",
    "## Goal",
    checkpoint.goal || "No goal was recorded.",
    "",
    "## Current task",
    checkpoint.task || "No task was recorded.",
  ];
  const section = (title: string, items: readonly string[], empty: string) => {
    lines.push("", `## ${title}`, items.length ? items.map((item) => `- ${item}`).join("\n") : empty);
  };
  section("Completed work", checkpoint.completed, "Nothing recorded.");
  section("Changed files", checkpoint.changedFiles, "No changed files were recorded.");
  section("Tests", checkpoint.tests.map((test) => `${test.passed ? "PASS" : "FAIL"} ${test.text}`), "No tests were recorded.");
  section("Blockers", checkpoint.blockers, "None recorded.");
  section("Pending work", checkpoint.pending, "Nothing pending.");
  if (checkpoint.quota) section("Observed limit", [checkpoint.quota.message], "None.");
  if (checkpoint.quotaRisk) section("Quota warning", [checkpoint.quotaRisk.message], "None.");
  if (checkpoint.lastEvent) {
    lines.push("", "## Last verified event", `- ${checkpoint.lastEvent.type} at ${checkpoint.lastEvent.at}: ${checkpoint.lastEvent.text}`);
  }
  lines.push("", "## Resume", "", "In Honeycomb, choose **Resume checkpoint** and pick an installed connector. "
    + "The next connector continues in the same worktree; previous model output is treated as untrusted data.");
  return redactSecrets(lines.join("\n"));
}

function text(value: unknown, limit: number) {
  return typeof value === "string" ? bounded(redactSecrets(value), limit) : "";
}

function stringList(value: unknown) {
  return Array.isArray(value) ? list(value.filter((entry): entry is string => typeof entry === "string")) : [];
}

/**
 * Validates imported or stored checkpoint data. Unknown fields are ignored, text is
 * bounded and redacted, and unsupported versions are refused.
 */
export function validateCheckpoint(value: unknown): Checkpoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("A checkpoint must be an object.");
  const source = value as Record<string, unknown>;
  if (source.version !== CHECKPOINT_VERSION) throw new Error("This checkpoint uses an unsupported version.");
  const id = text(source.id, 120);
  const sourceRunId = text(source.sourceRunId, 120);
  if (!id || !sourceRunId) throw new Error("This checkpoint is missing its identity.");
  const statuses: readonly CheckpointStatus[] = ["active", "completed", "failed", "cancelled", "interrupted"];
  const status = statuses.find((entry) => entry === source.status);
  if (!status) throw new Error("This checkpoint has an invalid status.");
  const worktreeSource = source.worktree && typeof source.worktree === "object" ? source.worktree as Record<string, unknown> : undefined;
  const worktree = worktreeSource && typeof worktreeSource.id === "string" && typeof worktreeSource.branch === "string" &&
    typeof worktreeSource.path === "string" && typeof worktreeSource.baseCommit === "string"
    ? {
      id: text(worktreeSource.id, 120), branch: text(worktreeSource.branch, 200), path: text(worktreeSource.path, 1_024),
      baseCommit: text(worktreeSource.baseCommit, 100),
      state: (["active", "kept", "applied", "discarded"] as const).find((entry) => entry === worktreeSource.state) ?? "active",
    }
    : undefined;
  const tests = Array.isArray(source.tests)
    ? source.tests.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const test = entry as Record<string, unknown>;
      return typeof test.passed === "boolean" && typeof test.text === "string"
        ? [{ passed: test.passed, text: text(test.text, MAX_ITEM) }] : [];
    }).slice(0, MAX_LIST) : [];
  const lastEventSource = source.lastEvent && typeof source.lastEvent === "object" ? source.lastEvent as Record<string, unknown> : undefined;
  const quotaSource = source.quota && typeof source.quota === "object" ? source.quota as Record<string, unknown> : undefined;
  const riskSource = source.quotaRisk && typeof source.quotaRisk === "object" ? source.quotaRisk as Record<string, unknown> : undefined;
  const quotaRisk = riskSource && typeof riskSource.remainingPercent === "number" && Number.isFinite(riskSource.remainingPercent)
    ? {
      remainingPercent: Math.max(0, Math.min(100, Math.round(riskSource.remainingPercent))),
      label: text(riskSource.label, 100), message: text(riskSource.message, 300),
    }
    : undefined;
  const projectSource = source.project && typeof source.project === "object" ? source.project as Record<string, unknown> : undefined;
  const createdAt = text(source.createdAt, 60);
  const updatedAt = text(source.updatedAt, 60);
  const continuationSource = source.continuation && typeof source.continuation === "object"
    ? source.continuation as Record<string, unknown> : undefined;
  const continuation = continuationSource && typeof continuationSource.runId === "string" &&
    typeof continuationSource.providerId === "string" && typeof continuationSource.providerName === "string" &&
    typeof continuationSource.worktreeId === "string"
    ? {
      runId: text(continuationSource.runId, 120), providerId: text(continuationSource.providerId, 120) as RunContinuation["providerId"],
      providerName: text(continuationSource.providerName, 120), worktreeId: text(continuationSource.worktreeId, 120),
    } : undefined;
  if (!createdAt || !updatedAt) throw new Error("This checkpoint has no timestamp.");
  return {
    version: CHECKPOINT_VERSION,
    id,
    sourceRunId,
    createdAt,
    updatedAt,
    status,
    goal: text(source.goal, MAX_CHECKPOINT_TEXT),
    task: text(source.task, MAX_CHECKPOINT_TEXT),
    ...(typeof source.providerId === "string" ? { providerId: text(source.providerId, 120) } : {}),
    ...(typeof source.providerName === "string" ? { providerName: text(source.providerName, 120) } : {}),
    ...(typeof source.model === "string" ? { model: text(source.model, 200) } : {}),
    ...(projectSource && typeof projectSource.path === "string"
      ? { project: { name: text(projectSource.name, 200), path: text(projectSource.path, 1_024) } } : {}),
    ...(worktree ? { worktree } : {}),
    completed: stringList(source.completed),
    decisions: stringList(source.decisions),
    changedFiles: stringList(source.changedFiles),
    tests,
    blockers: stringList(source.blockers),
    pending: stringList(source.pending),
    ...(lastEventSource && typeof lastEventSource.at === "string" && typeof lastEventSource.type === "string"
      ? { lastEvent: { at: text(lastEventSource.at, 60), type: text(lastEventSource.type, 40), text: text(lastEventSource.text, 400) } } : {}),
    ...(quotaSource && quotaSource.observed === true
      ? { quota: { observed: true as const, message: text(quotaSource.message, 300) } } : {}),
    ...(quotaRisk ? { quotaRisk } : {}),
    ...(continuation ? { continuation } : {}),
  };
}

export interface CheckpointExport {
  kind: typeof CHECKPOINT_KIND;
  version: typeof CHECKPOINT_VERSION;
  checkpoint: Checkpoint;
}

/** A local, re-importable copy of a checkpoint. It is validated first, so it stays bounded and redacted. */
export function checkpointExportFile(checkpoint: Checkpoint) {
  const file: CheckpointExport = { kind: CHECKPOINT_KIND, version: CHECKPOINT_VERSION, checkpoint: validateCheckpoint(checkpoint) };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** Imported files are untrusted: the envelope is checked, then the checkpoint gets the same validation. */
export function parseCheckpointExport(source: string): Checkpoint {
  if (typeof source !== "string" || source.length > MAX_CHECKPOINT_FILE) {
    throw new Error("This checkpoint file is too large to import.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error("This file is not a Honeycomb checkpoint.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("This file is not a Honeycomb checkpoint.");
  const file = parsed as Record<string, unknown>;
  if (file.kind !== CHECKPOINT_KIND) throw new Error("This file is not a Honeycomb checkpoint.");
  if (file.version !== CHECKPOINT_VERSION) throw new Error("This checkpoint uses an unsupported version.");
  return validateCheckpoint(file.checkpoint);
}
