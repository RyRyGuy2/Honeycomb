/**
 * Versioned contract for the Remote access gateway and the Honeycomb phone app.
 *
 * Everything here is safe to publish: the DTOs carry no filesystem paths,
 * credentials or provider secrets. Behaviour stays in the existing services;
 * this file only describes what a paired phone may see and ask for.
 *
 * It deliberately imports nothing, so the browser build can use it without
 * dragging in Node or Electron types. The unions below mirror `contracts.ts`.
 */
export type RemoteConnectorStatus = "checking" | "detected" | "missing" | "unavailable";
export type RemoteProviderId = string;
export type RemoteRunStatus = "running" | "stopping" | "completed" | "failed" | "cancelled";
export type RemoteWorkflowStatus = "running" | "waiting" | "stopping" | "completed" | "failed" | "cancelled" | "interrupted";

export const REMOTE_PROTOCOL_VERSION = 1;
export const REMOTE_MIN_PROTOCOL_VERSION = 1;
export const REMOTE_PATH_PREFIX = "/remote/v1";
export const REMOTE_EVENTS_PATH = `${REMOTE_PATH_PREFIX}/events`;
export const REMOTE_EVENT_HEADER = "sec-websocket-protocol";

/** Challenges are short-lived; a stolen challenge is useless once it is spent. */
export const REMOTE_CHALLENGE_TTL_MS = 60_000;
export const REMOTE_SESSION_TTL_MS = 10 * 60_000;
export const REMOTE_INVITATION_TTL_MS = 120_000;
export const REMOTE_EVENT_AUTH_TIMEOUT_MS = 5_000;
export const REMOTE_COMMAND_ID = /^[A-Za-z0-9_-]{8,100}$/;
export const REMOTE_DEVICE_ID = /^device-[0-9a-f]{32}$/;
export const REMOTE_COMPARISON_CODE = /^[A-HJ-NP-Z2-9]{6}$/;

export type RemoteErrorCode =
  | "invalid_input"
  | "unauthenticated"
  | "no_access"
  | "not_found"
  | "stale_state"
  | "unsupported_action"
  | "host_busy"
  | "provider_restricted"
  | "protocol_mismatch"
  | "rate_limited"
  | "resync_required"
  | "internal";

export interface RemoteErrorBody {
  code: RemoteErrorCode;
  message: string;
  requestId?: string;
  retryable: boolean;
  currentRevision?: number;
}

/** A phone's access level. Each tier includes the ones before it. */
export type RemoteTier = "view" | "operate" | "review";
export const REMOTE_TIER_RANK: Record<RemoteTier, number> = { view: 0, operate: 1, review: 2 };

export function isRemoteTier(value: unknown): value is RemoteTier {
  return value === "view" || value === "operate" || value === "review";
}

export function tierAllows(granted: RemoteTier, required: RemoteTier) {
  return REMOTE_TIER_RANK[granted] >= REMOTE_TIER_RANK[required];
}

export interface RemoteGrants {
  tier: RemoteTier;
  /** Enrolled opaque project ids. A device only ever sees projects listed here. */
  projectIds: string[];
}

/** Public, unauthenticated identity: enough to show the right computer name and refuse old apps. */
export interface RemoteInfo {
  protocolVersion: number;
  minProtocolVersion: number;
  computerId: string;
  computerName: string;
  /** False while Remote access is disabled, so a phone can say so plainly. */
  remoteEnabled: boolean;
  pairingOpen: boolean;
}

export interface RemoteDeviceRecord {
  id: string;
  name: string;
  /** The PWA origin this device was paired from. Requests must present it. */
  origin: string;
  publicKey: string;
  createdAt: string;
  approvedAt?: string;
  lastSeenAt?: string;
  revokedAt?: string;
  grants: RemoteGrants;
}

export interface RemoteDeviceSummary {
  id: string;
  name: string;
  origin: string;
  createdAt: string;
  approvedAt?: string;
  lastSeenAt?: string;
  grants: RemoteGrants;
}

export interface RemoteClaimSummary {
  id: string;
  deviceName: string;
  comparisonCode: string;
  createdAt: string;
  expiresAt: string;
  status: RemoteClaimStatus;
}

export type RemoteClaimStatus = "pending" | "approved" | "rejected" | "expired";
export type RemoteInvitationStatus = "idle" | "open" | "claimed" | "approved" | "expired";

export interface RemoteAccessStatus {
  enabled: boolean;
  host: string;
  port: number;
  /** The address a paired phone should use, when the owner configured one. */
  publicEndpoint?: string;
  startedAt?: string;
  lastConnectionAt?: string;
  lastConnectionOrigin?: string;
  /** The enrolled projects and the opaque ids a grant refers to. Desktop-only. */
  projects: Array<{ id: string; name: string }>;
  devices: RemoteDeviceSummary[];
  pendingClaims: RemoteClaimSummary[];
  activeSessions: number;
  recentActions: Array<{ at: string; deviceId: string; deviceName: string; action: string; outcome: string }>;
}

export interface RemoteAccessSettings {
  enabled: boolean;
  port: number;
  publicEndpoint: string;
  /** Extra browser origins the owner allows, beyond the gateway's own origin. */
  allowedOrigins: string[];
}

export const DEFAULT_REMOTE_SETTINGS: RemoteAccessSettings = {
  enabled: false,
  port: 47823,
  publicEndpoint: "",
  allowedOrigins: [],
};

/** One pairing invitation. The phone only ever sees the invitation secret. */
export interface RemotePairingOffer {
  /** The URL the QR encodes. The secret lives in the fragment, never in the query. */
  url: string;
  origin: string;
  comparisonCode: string;
  expiresAt: string;
  computerName: string;
}

export interface RemoteProject {
  id: string;
  name: string;
  /** Only present when the owner paired the phone with an enrolled project. */
  runs: number;
}

export interface RemoteConnector {
  id: RemoteProviderId;
  name: string;
  status: RemoteConnectorStatus;
  detail?: string;
  /** False when the phone cannot drive this connector; `reason` says what to do on the PC. */
  remote: boolean;
  reason?: string;
  edit: boolean;
}

export interface RemoteWorktree {
  id: string;
  projectId: string;
  branch: string;
  state: "active" | "kept" | "applied" | "discarded";
  baseCommit: string;
  changedFiles: number;
  reviewReady: boolean;
}

export interface RemoteDiffFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  patch: string;
  truncated?: boolean;
}

export interface RemoteReview {
  worktreeId: string;
  token: string;
  branch: string;
  targetCommit: string;
  patch: string;
  files: RemoteDiffFile[];
  /** True when the diff Honeycomb could read is only part of the change. */
  truncated: boolean;
}

export interface RemoteRunEvent {
  sequence: number;
  at: string;
  type: "started" | "stopping" | "tool_call" | "tool_result" | "notice" | "error" | "message" | "finished" | "test_result" | "usage";
  text: string;
  passed?: boolean;
  usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number; costUsd?: number };
}

export interface RemoteRunSummary {
  id: string;
  projectId?: string;
  conversationId: string;
  turnIndex: number;
  mode: "code" | "chat";
  providerId: RemoteProviderId;
  providerName: string;
  model?: string;
  edit: boolean;
  status: RemoteRunStatus;
  prompt: string;
  startedAt: string;
  finishedAt?: string;
  worktreeId?: string;
  revision: number;
}

export interface RemoteRunDetail extends RemoteRunSummary {
  events: RemoteRunEvent[];
  /** True when the phone is only shown the tail of a very long transcript. */
  eventsTruncated: boolean;
  usage: RemoteRunEvent["usage"];
}

export interface RemoteConversationSummary {
  id: string;
  projectId?: string;
  mode: "code" | "chat";
  title: string;
  providerId: RemoteProviderId;
  providerName: string;
  status: RemoteRunStatus;
  turns: number;
  startedAt: string;
  updatedAt: string;
  worktreeId?: string;
}

export interface RemoteGraphSummary {
  id: string;
  name: string;
  description: string;
  agents: number;
  editable: boolean;
}

export interface RemoteExecutionAgent {
  id: string;
  name: string;
  status: string;
  task?: string;
  result?: string;
  error?: string;
  dependsOn: string[];
}

export interface RemoteExecution {
  id: string;
  graphId: string;
  name: string;
  projectId?: string;
  status: string;
  startedAt: string;
  finishedAt?: string;
  revision: number;
  agents: RemoteExecutionAgent[];
  approvals: Array<{ id: string; from: string; to: string; task: string; createdAt: string }>;
  /** Recent events, newest last, bounded for a phone screen. */
  events: Array<{ at: string; type: string; text: string }>;
}

export interface RemoteWorkflowSummary {
  id: string;
  name: string;
  projectId?: string;
  status: RemoteWorkflowStatus;
  startedAt: string;
  finishedAt?: string;
  revision: number;
  smart: boolean;
  /** The gate, question or Freebuff step this run is waiting for. */
  waiting?: { kind: "question" | "freebuff" | "gate"; question?: string };
  steps: Array<{ id: string; title: string; status: string; detail?: string }>;
  reply?: string;
}

export interface RemoteUsageWindow {
  connector: string;
  label: string;
  remaining: number;
  unit: string;
  source?: "reported" | "estimated" | "manual";
  resetsAt?: number;
  detail?: string;
}

export interface RemoteUsage {
  checkedAt: string;
  windows: RemoteUsageWindow[];
  /** Connectors Honeycomb cannot read an allowance for; no number is implied. */
  unknown: string[];
}

export interface RemoteSnapshot {
  protocolVersion: number;
  computerId: string;
  computerName: string;
  serverEpoch: string;
  /** Cursor to hand back to the event stream. */
  watermark: number;
  device: RemoteDeviceSummary;
  projects: RemoteProject[];
  connectors: RemoteConnector[];
  conversations: RemoteConversationSummary[];
  runs: RemoteRunSummary[];
  worktrees: RemoteWorktree[];
  graphs: RemoteGraphSummary[];
  executions: RemoteExecution[];
  workflows: RemoteWorkflowSummary[];
  hostBusy: boolean;
  capabilities: RemoteCapabilities;
}

export interface RemoteCapabilities {
  commands: RemoteCommandName[];
  tiers: RemoteTier[];
  /** Features the phone must not pretend to offer on this PC. */
  unavailable: Array<{ feature: string; reason: string }>;
}

export type RemoteCommandName =
  | "startRun"
  | "continueRun"
  | "stopRun"
  | "startSmart"
  | "messageSmart"
  | "answerSmart"
  | "resumeSmart"
  | "rerouteSmart"
  | "startGraph"
  | "stopGraph"
  | "retryGraphAgent"
  | "decideGraphApproval"
  | "decideWorkflowGate"
  | "keepWorktree"
  | "applyWorktree"
  | "discardWorktree";

/** The tier each command needs, before any project check. */
export const REMOTE_COMMAND_TIER: Record<RemoteCommandName, RemoteTier> = {
  startRun: "operate",
  continueRun: "operate",
  stopRun: "operate",
  startSmart: "operate",
  messageSmart: "operate",
  answerSmart: "operate",
  resumeSmart: "operate",
  rerouteSmart: "operate",
  startGraph: "operate",
  stopGraph: "operate",
  retryGraphAgent: "operate",
  decideGraphApproval: "operate",
  decideWorkflowGate: "operate",
  keepWorktree: "review",
  applyWorktree: "review",
  discardWorktree: "review",
};

export function isRemoteCommand(value: unknown): value is RemoteCommandName {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(REMOTE_COMMAND_TIER, value);
}

export interface RemoteCommandRequest {
  commandId: string;
  command: RemoteCommandName;
  /** Required for anything that creates or reads project work. */
  projectId?: string;
  payload: Record<string, unknown>;
}

export type RemoteOperationStatus = "accepted" | "in_progress" | "completed" | "failed" | "unresolved";

export interface RemoteOperation {
  commandId: string;
  deviceId: string;
  command: RemoteCommandName;
  status: RemoteOperationStatus;
  acceptedAt: string;
  updatedAt: string;
  resourceId?: string;
  result?: Record<string, unknown>;
  error?: RemoteErrorBody;
}

export type RemoteResourceType = "run" | "execution" | "workflow" | "worktree" | "device" | "computer";

export interface RemoteEventEnvelope {
  protocolVersion: number;
  serverEpoch: string;
  sequence: number;
  resourceType: RemoteResourceType;
  resourceId: string;
  resourceRevision: number;
  eventType:
    | "run.updated"
    | "run.finished"
    | "execution.updated"
    | "workflow.updated"
    | "worktree.updated"
    | "device.revoked"
    | "computer.disabled";
  payload: Record<string, unknown>;
}

/** Messages the phone and the gateway exchange on the event socket. */
export type RemoteClientMessage =
  | { type: "auth"; token: string; protocolVersion: number; since?: number }
  | { type: "resync" }
  | { type: "ping" };

export type RemoteServerMessage =
  | { type: "ready"; serverEpoch: string; sequence: number; protocolVersion: number; deviceId: string }
  | { type: "event"; event: RemoteEventEnvelope }
  | { type: "resync_required"; reason: "epoch_changed" | "expired_cursor" | "revoked" | "lagging" }
  | { type: "error"; error: RemoteErrorBody }
  | { type: "pong" };

/** Errors the desktop uses to map a failure onto a stable code. */
export class RemoteRequestError extends Error {
  readonly code: RemoteErrorCode;
  readonly retryable: boolean;
  readonly currentRevision?: number;

  constructor(code: RemoteErrorCode, message: string, options: { retryable?: boolean; currentRevision?: number } = {}) {
    super(message);
    this.name = "RemoteRequestError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.currentRevision = options.currentRevision;
  }
}

/**
 * A stable, opaque project id. The phone never receives a filesystem path, and
 * the same project keeps its id across restarts so grants stay meaningful.
 *
 * Two independent 32-bit passes give 64 bits, so two enrolled projects cannot
 * share an id in practice; a shared id would widen a grant by accident.
 */
export function projectIdForPath(path: string) {
  let forward = 0x811c9dc5;
  let backward = 0x01000193;
  for (let index = 0; index < path.length; index++) {
    forward = Math.imul(forward ^ path.charCodeAt(index), 0x01000193) >>> 0;
    const reverse = path.charCodeAt(path.length - 1 - index);
    backward = Math.imul(backward ^ reverse, 0x01000193) >>> 0;
  }
  const width = (value: number) => value.toString(16).padStart(8, "0");
  return `project-${width(forward)}${width(backward)}${path.length.toString(16).padStart(4, "0")}`;
}
