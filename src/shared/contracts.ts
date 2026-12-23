import type { AccountStatus, AppInfo, BackupStatus, LegalDocument, UpdateStatus } from "./app-info.js";
import type { RoutingPolicy } from "./routing-policy.js";

export const CLI_PROVIDER_IDS = ["codex", "opencode", "claude", "antigravity", "github-copilot", "freecode", "kilo", "kiro", "codebuddy", "junie", "cline", "darce", "cursor", "devin", "vibe", "omi", "alysis", "clixad", "hermes", "nous"] as const;
export type CliProviderId = typeof CLI_PROVIDER_IDS[number];
export type ChatProfileId = `chat:${string}`;
export type ProviderId = CliProviderId | ChatProfileId;
export type WorkspaceMode = "code" | "chat";
export type ConnectorStatus = "checking" | "detected" | "missing" | "unavailable";

export type SetupConnectorId = CliProviderId | "freebuff" | "huawei";
export type SetupAction = "install" | "login";
export type SetupState = "running" | "completed" | "failed" | "cancelled";
export interface ConnectorSetupInfo {
  connector: SetupConnectorId;
  name: string;
  installSupported: boolean;
  loginSupported: boolean;
  installCommand?: string;
  loginCommand?: string;
  installUrl: string;
  accountUrl?: string;
  instructions: string[];
}
export interface ConnectorSetupSnapshot {
  id: string;
  connector: SetupConnectorId;
  action: SetupAction;
  state: SetupState;
  sequence: number;
  output: string;
  exitCode?: number;
}
export interface ConnectorSetupEvent {
  id: string;
  sequence: number;
  data?: string;
  state?: SetupState;
  exitCode?: number;
  message?: string;
}

export interface Connector {
  id: ProviderId;
  name: string;
  status: ConnectorStatus;
  version?: string;
  detail?: string;
  managed?: boolean;
  downloadAvailable?: boolean;
  chatOnly?: boolean;
  editOnly?: boolean;
  hidden?: boolean;
  /** Set only when the CLI reports its sign-in. A missing value means unknown, not signed out. */
  signedIn?: boolean;
}

export type ConnectorTestStatus = "passed" | "failed" | "skipped";

export interface ConnectorTestResult {
  id: ProviderId;
  name: string;
  status: ConnectorTestStatus;
  mode?: "chat" | "review" | "edit";
  durationMs?: number;
  message?: string;
  reply?: string;
}

export type ChatPresetId = "ollama" | "freellmapi" | "lm-studio" | "openrouter" | "gemini" | "llama-cpp" | "vllm" | "custom";

export interface ChatProfile {
  id: ChatProfileId;
  preset: ChatPresetId;
  name: string;
  baseUrl: string;
  model: string;
  manualModel?: string;
  hasApiKey: boolean;
}

export interface SaveChatProfile {
  id?: ChatProfileId;
  preset: ChatPresetId;
  name: string;
  baseUrl: string;
  manualModel: string;
  apiKey?: string;
}

export interface ModelCatalog {
  freeOnly?: boolean;
  models: Array<{ id: string; name: string; available: boolean; online: boolean; efforts?: string[]; defaultEffort?: string;
    price?: { input: number; output: number };
    /** Automatic routing leaves this model alone unless the user names or picks it. */
    manualOnly?: boolean }>;
  selected: string;
  defaultEfforts?: string[];
  localError?: string;
  onlineError?: string;
}

export interface ModelSelection {
  providerId: ProviderId;
  model: string;
}

export interface ProjectFolder {
  name: string;
  path: string;
}

export type DocumentNodeType = "folder" | "document";

export interface DocumentFolder {
  type: "folder";
  name: string;
  /** Absolute path under the project's Documents folder. */
  path: string;
  children: DocumentNode[];
  overviewMissing?: boolean;
  overviewStale?: boolean;
}

export interface DocumentFile {
  type: "document";
  name: string;
  path: string;
  size: number;
  mtimeMs: number;
}

export type DocumentNode = DocumentFolder | DocumentFile;

export interface DocumentContent {
  path: string;
  value: string;
  mtimeMs: number;
  dirty: boolean;
}

export interface ProposedDocumentChange {
  changeId: string;
  documentPath: string;
  baseValue: string;
  proposedValue: string;
  diff?: string;
  at: string;
}

export interface SearchResult {
  path: string;
  name: string;
  snippet: string;
}

export interface DocumentChatTurn {
  role: "user" | "provider";
  text: string;
  at: string;
}

export interface DocumentChatReply {
  text: string;
  proposedChange?: ProposedDocumentChange;
}

export interface DocumentChangeEvent {
  projectPath: string;
  path: string;
  reason: "saved" | "applied" | "undo";
}

export interface RunUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
}

export type FinishedRunStatus = "completed" | "failed" | "cancelled";
export type RunStatus = "running" | "stopping" | FinishedRunStatus;

export type WorktreeState = "active" | "kept" | "applied" | "discarded";

/** The branch and worktree an editing run works in. */
export interface RunWorktree {
  id: string;
  branch: string;
  path: string;
  baseCommit: string;
  state: WorktreeState;
}

/** A worktree record Honeycomb can clean up later. */
export interface WorktreeRecord extends RunWorktree {
  /** The project a manual terminal handoff (Freebuff, or Freecode when `handoff` says so) belongs to. */
  freebuffProject?: string;
  /** Which terminal CLI the handoff opened; absent means Freebuff. */
  handoff?: "freecode";
  repository: string;
  createdAt: string;
}

export type DiffStatus = "added" | "modified" | "deleted" | "renamed";

export interface DiffFile {
  path: string;
  status: DiffStatus;
  patch: string;
  truncated?: boolean;
}

export interface RunDiff {
  baseCommit: string;
  files: DiffFile[];
  truncated?: boolean;
}

export interface WorktreeApplyReview {
  token: string;
  repository: string;
  branch: string;
  targetCommit: string;
  patch: string;
}

export type WorktreeApplyResult =
  | { status: "stale"; review: WorktreeApplyReview }
  | { status: "applied"; branch: string; commit: string };

export interface FreebuffExchange {
  prompt?: string;
  reply: string;
}

export type FreebuffContext = FreebuffExchange | { transcript: string };

export interface FreebuffAttachment {
  worktreeId: string;
  source: "saved" | "export";
}

export type FreebuffReview =
  | { available: false }
  | { available: true; diff: RunDiff; transcriptReady: boolean; savedExchanges: FreebuffExchange[] };

export type RunEventData =
  | { type: "started" | "stopping" | "tool_call" | "tool_result" | "notice" | "error"; text: string }
  | { type: "message"; text: string; updatedAt?: string }
  | { type: "finished"; status: FinishedRunStatus; text: string }
  | { type: "test_result"; text: string; passed: boolean }
  | ({ type: "usage" } & RunUsage);

export type RunEvent = RunEventData & {
  runId: string;
  sequence: number;
  at: string;
};

export interface ConversationContextSummary {
  includedTurns: number;
  omittedTurns: number;
  /** True when the CLI resumed its own saved session instead of receiving a transcript. */
  resumed?: true;
  shortenedTurns: number;
}

/** Provenance for a run started by continuing a finished run in the same worktree. */
export interface RunContinuation {
  runId: string;
  providerId: ProviderId;
  providerName: string;
  worktreeId: string;
}

export interface Run {
  id: string;
  conversationId?: string;
  turnIndex?: number;
  context?: ConversationContextSummary;
  freebuffContext?: FreebuffContext;
  /** The CLI session this turn used and the folder it is tied to, so the next turn can resume it. */
  session?: { id: string; cwd: string };
  providerId: ProviderId;
  providerName: string;
  folder?: ProjectFolder;
  mode?: WorkspaceMode;
  /** True when this turn was asked to edit inside an isolated Git worktree. */
  edit?: boolean;
  /** True for a connector smoke test shown as a chat and kept out of saved history. */
  connectorTest?: true;
  worktree?: RunWorktree;
  diff?: RunDiff;
  /** The workflow run that started this turn, when it came from a workflow step. */
  workflowRunId?: string;
  /** The graph execution that started this turn, when it came from an agent graph. */
  graphExecutionId?: string;
  /** The configured graph agent this turn belongs to. */
  graphAgentId?: string;
  /** Set when this run continues another run's work in the same worktree. */
  continuedFrom?: RunContinuation;
  workflowPlanner?: true;
  /** Effective model when a connector or chat connection supplies one. */
  model?: string;
  /** Per-run model chosen by a workflow step. Blank turns use the connector selection. */
  modelOverride?: string;
  /** Per-run time limit in milliseconds. */
  timeoutMs?: number;
  prompt: string;
  startedAt: string;
  finishedAt?: string;
  status: RunStatus;
  events: RunEvent[];
  usage: RunUsage;
  revision: number;
}

export interface StartRunRequest {
  providerId: ProviderId;
  prompt: string;
  conversationId?: string;
  freebuff?: FreebuffAttachment;
  effort?: string;
  mode?: WorkspaceMode;
  model?: string;
  /** Request an edit in a dedicated Git worktree instead of a read-only review. */
  edit?: boolean;
  /** Start a visible connector smoke test. It uses a short prompt and no worktree. */
  connectorTest?: true;
  /** Workflow steps run in an existing worktree instead of creating one. */
  worktreeId?: string;
  /** Set for turns started by a workflow step. */
  workflowRunId?: string;
  /** Set for turns started by an agent graph execution. */
  graphExecutionId?: string;
  /** Set for turns started by a configured graph agent. */
  graphAgentId?: string;
  /** Model chosen by a workflow step. */
  modelOverride?: string;
  /** Time limit for this run. */
  timeoutMs?: number;
}

export interface ResumeCheckpointRequest {
  checkpointId: string;
  /** Required for a standalone checkpoint; ignored for a continuous job checkpoint. */
  providerId?: CliProviderId;
  model: string;
  effort: string;
  brief: string;
  includeResult: boolean;
  includeFiles: boolean;
  includeTests: boolean;
}

export interface ContinueRunRequest {
  sourceRunId: string;
  providerId: CliProviderId;
  model: string;
  effort: string;
  brief: string;
  includeResult: boolean;
  includeFiles: boolean;
  includeTests: boolean;
}

export type WorkflowStepKind = "agent" | "gate";

/** One connector run inside a workflow. */
export type WorkflowProviderId = CliProviderId | "freebuff";

export interface WorkflowAgentStep {
  id: string;
  kind: "agent";
  title: string;
  providerId: WorkflowProviderId;
  /** Blank uses the connector's own model selection. */
  model: string;
  /** Blank uses the connector default thinking level. */
  effort: string;
  mode: WorkspaceMode;
  /** Ask the connector to edit in the workflow worktree. */
  edit: boolean;
  prompt: string;
  /** Earlier steps whose results are handed to this step. */
  inputs: string[];
  /** Names this step's result for later steps. */
  output: string;
  timeoutMs: number;
}

/** A decision point between agent steps. */
export interface WorkflowGateStep {
  id: string;
  kind: "gate";
  title: string;
  /** Earlier agent step that receives a rejection. */
  feedbackStepId: string;
  /** Earlier agent whose verdict drives the gate. Omit for human review. */
  judgeStepId?: string;
  maxRevisions: number;
}

export type WorkflowStep = WorkflowAgentStep | WorkflowGateStep;

/** A saved workflow. Definitions are data only and live in the project. */
export interface WorkflowDefinition {
  id: string;
  name: string;
  description: string;
  steps: WorkflowStep[];
}

export interface SavedWorkflow extends WorkflowDefinition {
  updatedAt: string;
}

export type WorkflowStepStatus = "pending" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "skipped";
export type FinishedWorkflowStatus = "completed" | "failed" | "cancelled" | "interrupted";
export type WorkflowRunStatus = "running" | "waiting" | "stopping" | FinishedWorkflowStatus;

export interface WorkflowStepRun {
  stepId: string;
  /** Run revision when this attempt began, including ties in wall-clock time. */
  order?: number;
  status: WorkflowStepStatus;
  runId?: string;
  startedAt?: string;
  finishedAt?: string;
  /** Rejections handled at this gate. */
  revisions?: number;
  detail?: string;
  feedback?: string;
  freebuffReply?: string;
  activeIntervals?: Array<{ start: number; end?: number }>;
  usage?: RunUsage;
}

/** A workflow run record. Honeycomb keeps these in userData, never in the project. */
export interface WorkflowRun {
  id: string;
  workflowId: string;
  workflowName: string;
  definition: WorkflowDefinition;
  folder?: ProjectFolder;
  goal?: string;
  status: WorkflowRunStatus;
  startedAt: string;
  finishedAt?: string;
  currentIndex: number;
  steps: WorkflowStepRun[];
  previousAttempts?: WorkflowStepRun[];
  worktree?: RunWorktree;
  diff?: RunDiff;
  error?: string;
  usage?: RunUsage;
  smart?: SmartRunState;
  revision: number;
}

export type SmartConnector = CliProviderId | "freebuff";
import type { CommitSettings } from "./commit-attribution.js";

export type SmartStrength = "fast" | "coding" | "deep";
export type SmartBilling = "free" | "included" | "metered";
export type SmartFreebuffPolicy = "fallback" | "prefer" | "explicit" | "off";

export interface SmartDelegation {
  action: "delegate";
  title: string;
  prompt: string;
  strength: SmartStrength;
  mode: "chat" | "code";
  edit: boolean;
  model: string;
  connector?: SmartConnector;
  effort: string;
  reason: string;
    inputs: string[];
  finishWithReply?: boolean;
  /** Milestone this task serves in a continuous job. */
  milestone?: string;
}

export type ContinuousJobStatus = "active" | "paused" | "interrupted" | "completed" | "blocked" | "budget-exhausted";
export type ContinuousMilestoneState = "pending" | "active" | "implemented" | "completed" | "blocked";

export interface ContinuousMilestone {
  id: string;
  title: string;
  acceptance: string;
  state: ContinuousMilestoneState;
  /** Worker attempts spent on this milestone. */
  attempts: number;
  /** Bounded summaries from dispatched workers, including review evidence. */
  evidence: string;
  /** Step ids dispatched for this milestone. */
  tasks: string[];
  completedAt?: string;
}

export interface ContinuousBudget {
  maxWorkerAttempts?: number;
  maxElapsedMs?: number;
  maxUsd?: number;
  maxTokens?: number;
  maxConsecutiveFailures?: number;
}

/** The owner's explicit opt-in to continuous operation for one Smart job. */
export interface ContinuousRunRequest {
  acceptance: string;
  milestones?: Array<{ title: string; acceptance?: string }>;
  budget?: ContinuousBudget;
}

export interface ContinuousJob {
  version: 1;
  status: ContinuousJobStatus;
  goal: string;
  acceptance: string;
  milestones: ContinuousMilestone[];
  budget: ContinuousBudget;
  attempts: number;
  consecutiveFailures: number;
  /** Times the coordinator tried to finish while milestones were still open. */
  prematureFinishes: number;
  /** Times the same task was dispatched without a milestone transition. */
  repeatedTasks: number;
  lastTaskSignature?: string;
  /** Active work time, excluding owner waits, so a restart does not consume the budget. */
  elapsedMs: number;
  clockStartedAt?: string;
  usage?: RunUsage;
  unknownCost: boolean;
  unknownTokens: boolean;
  waitingReason?: string;
  stopReason?: string;
  blockers: Array<{ at: string; reason: string }>;
  startedAt: string;
  updatedAt: string;
  handoff?: { revision: number; baseCommit?: string; files: string[]; testEvidence: string; remaining: string[]; decisions: string[] };
}

export interface SmartSettings {
  agentControl: 0 | 1 | 2;
  order: SmartConnector[];
  disabled: SmartConnector[];
  freebuff: SmartFreebuffPolicy;
  strengths: Array<{ connector: SmartConnector; model: string; strengths: SmartStrength[]; billing?: SmartBilling }>;
  allowOverage: boolean;
  usageBudgets?: UsageBudget[];
  workerTimeoutMs?: number;
  /** The owner's saved route order. Absent until a policy is saved, so Smart keeps its legacy ranking. */
  routingPolicy?: RoutingPolicy;
}

export interface UsageBudget {
  connector: SmartConnector;
  provider?: string;
  model: string;
  limit: number;
  unit: "requests" | "tokens" | "credits" | "usd" | "hours";
  tokensPerCredit?: number;
  period: "day" | "month" | "manual";
  timezone: "local" | "utc";
  used: number;
  since: number;
  resetsAt?: number;
}

export interface SmartWorkerOption extends SmartChoice {
  self?: boolean;
  available: boolean;
  quota?: ConnectorQuota;
}

export interface SmartRunRequest {
  goal: string;
  projectPath?: string;
  conversationId?: string;
  sourceWorkflowId?: string;
  access: "chat" | "review" | "edit";
  orchestrator: SmartOrchestrator;
  /** Present only when the owner explicitly starts a continuous job. */
  continuous?: ContinuousRunRequest;
}

export interface SmartOrchestrator {
  connector: CliProviderId;
  model: string;
  effort: string;
}

export interface SmartChoice {
  connector: SmartConnector;
  model: string;
  effort: string;
  reason: string;
}

export interface SmartRunState {
  access: SmartRunRequest["access"];
  context: string;
  settings: SmartSettings;
  freebuffDirective: "exclude" | "request" | "default";
  selection: Record<string, SmartChoice>;
  attempts: number;
  orchestrator?: SmartOrchestrator;
  orchestratorSwitches?: { from: SmartOrchestrator; to: SmartOrchestrator }[];
  reply?: string;
  replyFrom?: SmartConnector;
  proposedTask?: SmartDelegation;
  approvedTask?: SmartDelegation;
  workerOptions?: SmartWorkerOption[];
  blockedRoutes?: string[];
  answer?: string;
  messages?: Array<{ text: string; sentAt: string }>;
  continuous?: ContinuousJob;
  pending?: { kind: "question"; question: string } | { kind: "freebuff"; stepId: string; prompt: string; finishWithReply?: boolean };
}

export interface QuotaWindow {
  id: string;
  label: string;
  remaining: number;
  unit: "percent" | "hours" | "credits" | "tokens" | "requests" | "usd";
  resetsAt?: number;
  durationMinutes?: number;
  models?: string[];
  provider?: string;
  source?: "reported" | "estimated" | "manual";
  soft?: boolean;
  incomplete?: boolean;
  /** Shown to the user but never used to block or rank routing (learned estimates, manual readings). */
  advisory?: boolean;
  /** How the number was obtained, for example the learned sample count and observed range. */
  detail?: string;
}

export interface LearningCard {
  poolId: string;
  model: string;
  state: "learning" | "provisional" | "estimated";
  /** Eligible exhausted periods behind the estimate. */
  samples: number;
  meanTokens?: number;
  minTokens?: number;
  maxTokens?: number;
  consumedTokens?: number;
  percentRemaining: number | null;
  conservativePercent: number | null;
  exceeded: boolean;
  incompleteUsage: boolean;
  lowerBounds: number;
  exclusions: Array<{ reason: string; count: number }>;
  selectedModel?: string;
  mixedModels: boolean;
  periodEndsAt?: number;
  sampleIds: string[];
}

export interface ConnectorQuota {
  connector: ProviderId | "freebuff";
  status: "available" | "unavailable" | "stale";
  checkedAt?: number;
  windows: QuotaWindow[];
  observations?: Array<{ model: string; exhaustedAt: number; resetObservedAt?: number }>;
  /** Reset schedule that can be stated without account data, recalculated on every read. */
  schedule?: import("./quota-registry.js").ScheduleEntry[];
  learning?: LearningCard[];
}

export interface ManualUsageObservation {
  connector: string;
  label: string;
  remainingPercent?: number;
  resetAt?: number;
  model?: string;
  note?: string;
}

export interface FreebuffTerminalEvent {
  id: string;
  data?: string;
  state?: "copied" | "clipboard-error" | "history-unavailable" | "reply" | "closed";
}

export interface WorkflowPlanRequest {
  providerId: CliProviderId | ChatProfileId;
  model: string;
  prompt: string;
  previous?: WorkflowDefinition;
  history?: Array<{ prompt: string; reply: string }>;
}

export interface WorkflowPlanReply {
  reply: string;
  workflow?: WorkflowDefinition;
  usage: RunUsage;
  failed?: true;
}

export type WorkflowGateDecision = "approved" | "rejected";

export interface WorkflowDecisionRequest {
  runId: string;
  decision: WorkflowGateDecision;
  feedback?: string;
}

export type WorkflowChange =
  | { type: "run"; run: WorkflowRun }
  | { type: "open"; runId: string }
  | { type: "definitions" };

export type GraphChange =
  | { type: "execution"; execution: import("./agent-graph.js").GraphExecution }
  | { type: "definitions" };

/** The run scheduler's admission state, so a composer can explain why sending waits. */
export interface RunCapacity {
  /** Turns that are running or stopping. */
  active: number;
  /** Turns the owner's limit admits at once across chats, graph agents and workflows. */
  limit: number;
}

export interface AppState {
  folder: ProjectFolder | undefined;
  projects: ProjectFolder[];
  runs: Run[];
  mode?: WorkspaceMode;
  worktrees?: WorktreeRecord[];
  capacity?: RunCapacity;
}

export interface SidebarMenuRequest {
  target: "chat" | "project" | "workflow";
  id: string;
  x: number;
  y: number;
}

export interface IpcCalls {
  "connector-setup-info": (id: SetupConnectorId) => ConnectorSetupInfo;
  "open-connector-setup": (request: { connector: SetupConnectorId; action: SetupAction }) => ConnectorSetupSnapshot;
  "connector-setup-input": (request: { id: string; data: string }) => void;
  "resize-connector-setup": (request: { id: string; cols: number; rows: number }) => void;
  "close-connector-setup": (id: string) => void;
  "copy-install-command": (command: string) => void;
  "copy-workflow-command": (id: string) => void;
  "open-freebuff": (request: { prompt: string; id?: string; replace?: boolean; handoff?: "freecode" }) => WorktreeRecord;
  "review-freebuff": (id: string) => FreebuffReview;
  "copy-freebuff-model": () => void;
  "copy-freebuff-export": () => void;
  state: () => AppState;
  "run-capacity": () => RunCapacity;
  "factory-reset": () => boolean;
  "app-info": () => AppInfo;
  "check-updates": (manual: boolean) => UpdateStatus;
  "set-update-checks": (automatic: boolean) => UpdateStatus;
  "open-release-page": () => void;
  "dismiss-welcome": () => void;
  "accept-terms": () => void;
  "sign-in": () => AccountStatus;
  "cancel-sign-in": () => void;
  "skip-sign-in": () => AccountStatus;
  "sign-out": () => AccountStatus;
  "backup-status": () => BackupStatus;
  /** Returns nothing when the folder dialog is cancelled. */
  "enable-backups": (passphrase: string) => BackupStatus | undefined;
  "back-up-now": () => BackupStatus;
  "disable-backups": () => BackupStatus;
  "restore-backup": (passphrase: string) => boolean;
  "export-data": () => boolean;
  "legal-document": (name: LegalDocument) => string;
  "copy-diagnostics": () => void;
  "open-data-folder": () => void;
  "report-problem": () => void;
  "report-error": (error: { message: string; stack?: string }) => void;
  "reload-window": () => void;
  "inspect-providers": () => Connector[];
  "chat-profiles": () => ChatProfile[];
  "save-chat-profile": (profile: SaveChatProfile) => ChatProfile;
  "remove-chat-profile": (id: ChatProfileId) => void;
  "remove-connector": (id: CliProviderId) => void;
  "restore-connector": (id: CliProviderId) => void;
  "test-chat-profile": (selection: { id: ChatProfileId; model: string }) => void;
  "test-connectors": () => ConnectorTestResult[];
  "install-opencode": () => void;
  "list-models": (providerId: ProviderId) => ModelCatalog;
  "list-opencode-efforts": (model: string) => string[];
  "set-kilo-free-only": (freeOnly: boolean) => void;
  "set-model": (selection: ModelSelection) => void;
  "test-opencode": () => void;
  "choose-folder": () => ProjectFolder | undefined;
  "set-mode": (mode: WorkspaceMode) => void;
  "select-project": (path: string) => ProjectFolder;
  "start-run": (request: StartRunRequest) => string;
  "continue-run": (request: ContinueRunRequest) => string;
  "list-checkpoints": () => import("./checkpoints.js").Checkpoint[];
  "export-checkpoint": (id: string) => boolean;
  "export-checkpoint-json": (id: string) => boolean;
  "import-checkpoint": () => import("./checkpoints.js").Checkpoint | undefined;
  "resume-checkpoint": (request: ResumeCheckpointRequest) => string;
  "open-reply-link": (url: string) => void;
  "stop-run": (runId: string) => void;
  "keep-worktree": (worktreeId: string) => boolean;
  "review-worktree-apply": (worktreeId: string) => WorktreeApplyReview;
  "apply-worktree": (request: { id: string; token: string }) => WorktreeApplyResult;
  "discard-worktree": (worktreeId: string) => boolean;
  "sidebar-menu": (request: SidebarMenuRequest) => boolean;
  "list-agent-graphs": () => { graphs: import("./agent-graph.js").StoredGraph<import("./agent-graph.js").GraphDefinition>[]; issues: Array<{ file: string; error: string }> };
  "read-agent-graph": (id: string) => import("./agent-graph.js").StoredGraph<import("./agent-graph.js").GraphDefinition> | undefined;
  "read-agent-graph-layout": (id: string) => import("./agent-graph.js").StoredGraph<import("./agent-graph.js").GraphLayout> | undefined;
  "save-agent-graph": (request: { definition: import("./agent-graph.js").GraphDefinition; expectedRevision: number }) => import("./agent-graph.js").StoredGraph<import("./agent-graph.js").GraphDefinition>;
  "save-agent-graph-layout": (request: { layout: import("./agent-graph.js").GraphLayout; expectedRevision: number }) => import("./agent-graph.js").StoredGraph<import("./agent-graph.js").GraphLayout>;
  "delete-agent-graph": (request: { id: string; expectedRevision: number }) => boolean;
  "migrate-agent-graphs": () => import("./agent-graph.js").GraphMigrationReport;
  "graph-templates": () => import("./agent-graph.js").GraphDefinition[];
  "read-workflow-graph-layout": (scope: import("./workflow-graph.js").WorkflowGraphScope) => import("./agent-graph.js").StoredGraph<import("./agent-graph.js").GraphLayout> | undefined;
  "save-workflow-graph-layout": (request: { scope: import("./workflow-graph.js").WorkflowGraphScope; layout: import("./workflow-graph.js").WorkflowGraphLayout; expectedRevision: number }) => import("./agent-graph.js").StoredGraph<import("./agent-graph.js").GraphLayout>;
  "list-graph-executions": () => { executions: import("./agent-graph.js").StoredGraph<import("./agent-graph.js").GraphExecution>[]; issues: Array<{ file: string; error: string }> };
  "read-graph-execution": (id: string) => import("./agent-graph.js").StoredGraph<import("./agent-graph.js").GraphExecution> | undefined;
  "delete-graph-execution": (request: { executionId: string }) => boolean;
  "start-graph-execution": (request: import("./agent-graph.js").StartGraphExecutionRequest) => import("./agent-graph.js").GraphExecution;
  "stop-graph-execution": (request: { executionId: string }) => void;
  "retry-graph-agent": (request: { executionId: string; agentId: string }) => import("./agent-graph.js").GraphExecution;
  "delegate-graph-task": (request: { executionId: string; from: string; to: string; kind: "delegation" | "communication"; task: string }) => { execution?: import("./agent-graph.js").GraphExecution; approval?: import("./agent-graph.js").GraphApproval };
  "approve-graph-delegation": (request: { executionId: string; approvalId: string; approve: boolean }) => import("./agent-graph.js").GraphExecution;
  "add-graph-agent": (request: { executionId: string; agent: import("./agent-graph.js").GraphAgent }) => import("./agent-graph.js").GraphExecution;
  "update-graph-agent": (request: { executionId: string; agentId: string; agent: import("./agent-graph.js").GraphAgent }) => import("./agent-graph.js").GraphExecution;
  "remove-graph-agent": (request: { executionId: string; agentId: string }) => import("./agent-graph.js").GraphExecution;
  "add-graph-edge": (request: { executionId: string; edge: import("./agent-graph.js").GraphEdge }) => import("./agent-graph.js").GraphExecution;
  "remove-graph-edge": (request: { executionId: string; edgeId: string }) => import("./agent-graph.js").GraphExecution;
  "list-workflows": () => SavedWorkflow[];
  "workflow-templates": () => WorkflowDefinition[];
  "plan-workflow": (request: WorkflowPlanRequest) => WorkflowPlanReply;
  "save-workflow": (workflow: WorkflowDefinition) => SavedWorkflow;
  "delete-workflow": (id: string) => boolean;
  "list-workflow-runs": () => WorkflowRun[];
  "start-workflow": (id: string) => string;
  "run-workflow-command": (request: { argument: string; projectPath?: string }) => string;
  "stop-workflow": (runId: string) => void;
  "continue-workflow": (request: { runId: string; providerId: WorkflowProviderId; model?: string; effort?: string }) => void;
  "workflow-decision": (request: WorkflowDecisionRequest) => void;
  "open-workflow-freebuff": (request: { runId: string; stepId: string }) => string;
  "copy-workflow-freebuff": (request: { runId: string; stepId: string }) => void;
  "submit-workflow-freebuff": (request: { runId: string; stepId: string; reply: string }) => void;
  "smart-settings": () => SmartSettings;
  "save-smart-settings": (settings: SmartSettings) => SmartSettings;
  "commit-settings": () => CommitSettings;
  "save-commit-settings": (settings: CommitSettings) => CommitSettings;
  "agent-run-settings": () => import("./agent-runs.js").AgentRunSettings;
  "save-agent-run-settings": (settings: import("./agent-runs.js").AgentRunSettings) => import("./agent-runs.js").AgentRunSettings;
  "connector-quotas": (refresh: boolean) => ConnectorQuota[];
  "freebuff-usage-timer": (request: { runId: string; stepId?: string; active: boolean }) => void;
  "usage-history": (query: import("./usage-journal.js").HistoryQuery) => import("./usage-journal.js").DailyRollup[];
  "usage-plan": () => string;
  "usage-export": (format: "json" | "csv") => boolean;
  "usage-import": () => { added: number; rejected: number } | undefined;
  "usage-record-manual": (request: ManualUsageObservation) => void;
  "preview-smart": (request: SmartRunRequest) => { choice?: SmartChoice; reply?: string; orchestrator?: SmartOrchestrator };
  "start-smart": (request: SmartRunRequest) => string;
  "message-smart": (request: { runId: string; message: string }) => void;
  "answer-smart": (request: { runId: string; answer: string }) => void;
  "select-smart-worker": (request: { runId: string; connector: SmartConnector; model: string; revision: number }) => void;
  "resume-smart": (runId: string) => void;
  "reroute-smart": (runId: string) => void;
  "open-smart-freebuff": (runId: string) => string;
  "copy-smart-freebuff": (request: { runId: string; item: "model" | "task" }) => void;
  "reply-smart-freebuff": (request: { runId: string; reply: string; model?: string }) => void;
  "freebuff-terminal-input": (request: { id: string; data: string; enter: boolean }) => void;
  "resize-freebuff-terminal": (request: { id: string; cols: number; rows: number }) => void;
  "close-freebuff-terminal": (id: string) => void;
  /** Canonical MCP/runtime state, read from the background runtime. */
  "runtime-run": (runId?: string) => import("./runtime.js").RuntimeRunView | undefined;
  "runtime-list": () => import("./runtime.js").RuntimeRunView[];
  "runtime-cancel": (runId: string) => import("./runtime.js").RuntimeRunView | undefined;
  "mcp-setup-status": () => import("./mcp-setup.js").McpSetupStatus;
  "mcp-setup-codex": () => import("./mcp-setup.js").McpSetupStatus;
  "copy-mcp-setup-command": () => void;
  "mcp-setup-freebuff": () => import("./mcp-setup.js").McpSetupStatus;
  "copy-mcp-freebuff-config": () => void;
  "documents-list-tree": (projectPath: string) => DocumentNode[];
  "documents-read-overview": (request: { projectPath: string; folderPath: string }) => DocumentContent;
  "documents-read": (request: { projectPath: string; path: string }) => DocumentContent;
  "documents-write": (request: { projectPath: string; path: string; value: string; expectMtimeMs?: number }) => DocumentContent;
  "documents-create-folder": (request: { projectPath: string; parentPath: string; name: string }) => DocumentFolder;
  "documents-create-document": (request: { projectPath: string; parentPath: string; name: string }) => DocumentFile;
  "documents-rename": (request: { projectPath: string; path: string; newName: string }) => DocumentNode;
  "documents-move": (request: { projectPath: string; path: string; targetParentPath: string }) => DocumentNode;
  "documents-delete": (request: { projectPath: string; path: string }) => void;
  "documents-refresh-overview": (request: { projectPath: string; folderPath: string }) => DocumentContent;
  "documents-search": (request: { projectPath: string; query: string }) => SearchResult[];
  "document-chat-send": (request: { projectPath: string; documentPath: string; providerId: string; message: string }) => DocumentChatReply;
  "document-chat-apply": (request: { projectPath: string; documentPath: string; changeId: string }) => DocumentContent;
  "document-chat-discard": (request: { projectPath: string; documentPath: string; changeId: string }) => void;
  "document-chat-undo": (request: { projectPath: string; documentPath: string }) => DocumentContent;
  "document-chat-history": (request: { projectPath: string; documentPath: string }) => DocumentChatTurn[];
  "document-chat-pending": (request: { projectPath: string; documentPath: string }) => ProposedDocumentChange[];
}

type Invoke<Channel extends keyof IpcCalls> =
  (...args: Parameters<IpcCalls[Channel]>) => Promise<ReturnType<IpcCalls[Channel]>>;

export interface HoneycombApi {
  connectorSetupInfo: Invoke<"connector-setup-info">;
  openConnectorSetup: Invoke<"open-connector-setup">;
  connectorSetupInput: Invoke<"connector-setup-input">;
  resizeConnectorSetup: Invoke<"resize-connector-setup">;
  closeConnectorSetup: Invoke<"close-connector-setup">;
  onConnectorSetup(callback: (event: ConnectorSetupEvent) => void): () => void;
  copyInstallCommand: Invoke<"copy-install-command">;
  copyWorkflowCommand: Invoke<"copy-workflow-command">;
  openFreebuff: Invoke<"open-freebuff">;
  reviewFreebuff: Invoke<"review-freebuff">;
  copyFreebuffModel: Invoke<"copy-freebuff-model">;
  copyFreebuffExport: Invoke<"copy-freebuff-export">;
  getState: Invoke<"state">;
  runCapacity: Invoke<"run-capacity">;
  factoryReset: Invoke<"factory-reset">;
  appInfo: Invoke<"app-info">;
  checkUpdates: Invoke<"check-updates">;
  setUpdateChecks: Invoke<"set-update-checks">;
  openReleasePage: Invoke<"open-release-page">;
  dismissWelcome: Invoke<"dismiss-welcome">;
  acceptTerms: Invoke<"accept-terms">;
  signIn: Invoke<"sign-in">;
  cancelSignIn: Invoke<"cancel-sign-in">;
  skipSignIn: Invoke<"skip-sign-in">;
  signOut: Invoke<"sign-out">;
  backupStatus: Invoke<"backup-status">;
  enableBackups: Invoke<"enable-backups">;
  backUpNow: Invoke<"back-up-now">;
  disableBackups: Invoke<"disable-backups">;
  restoreBackup: Invoke<"restore-backup">;
  exportData: Invoke<"export-data">;
  legalDocument: Invoke<"legal-document">;
  copyDiagnostics: Invoke<"copy-diagnostics">;
  openDataFolder: Invoke<"open-data-folder">;
  reportProblem: Invoke<"report-problem">;
  reportError: Invoke<"report-error">;
  reloadWindow: Invoke<"reload-window">;
  inspectProviders: Invoke<"inspect-providers">;
  chatProfiles: Invoke<"chat-profiles">;
  saveChatProfile: Invoke<"save-chat-profile">;
  removeChatProfile: Invoke<"remove-chat-profile">;
  removeConnector: Invoke<"remove-connector">;
  restoreConnector: Invoke<"restore-connector">;
  testChatProfile: Invoke<"test-chat-profile">;
  testConnectors: Invoke<"test-connectors">;
  installOpenCode: Invoke<"install-opencode">;
  listModels: Invoke<"list-models">;
  listOpenCodeEfforts: Invoke<"list-opencode-efforts">;
  setKiloFreeOnly: Invoke<"set-kilo-free-only">;
  setModel: Invoke<"set-model">;
  listOpenCodeModels(): Promise<ModelCatalog>;
  setOpenCodeModel(model: string): Promise<void>;
  testOpenCode: Invoke<"test-opencode">;
  chooseFolder: Invoke<"choose-folder">;
  setMode: Invoke<"set-mode">;
  selectProject: Invoke<"select-project">;
  startRun: Invoke<"start-run">;
  continueRun: Invoke<"continue-run">;
  listCheckpoints: Invoke<"list-checkpoints">;
  exportCheckpoint: Invoke<"export-checkpoint">;
  exportCheckpointJson: Invoke<"export-checkpoint-json">;
  importCheckpoint: Invoke<"import-checkpoint">;
  resumeCheckpoint: Invoke<"resume-checkpoint">;
  openReplyLink: Invoke<"open-reply-link">;
  stopRun: Invoke<"stop-run">;
  keepWorktree: Invoke<"keep-worktree">;
  reviewWorktreeApply: Invoke<"review-worktree-apply">;
  applyWorktree: Invoke<"apply-worktree">;
  discardWorktree: Invoke<"discard-worktree">;
  showSidebarMenu: Invoke<"sidebar-menu">;
  listAgentGraphs: Invoke<"list-agent-graphs">;
  readAgentGraph: Invoke<"read-agent-graph">;
  readAgentGraphLayout: Invoke<"read-agent-graph-layout">;
  saveAgentGraph: Invoke<"save-agent-graph">;
  saveAgentGraphLayout: Invoke<"save-agent-graph-layout">;
  deleteAgentGraph: Invoke<"delete-agent-graph">;
  migrateAgentGraphs: Invoke<"migrate-agent-graphs">;
  graphTemplates: Invoke<"graph-templates">;
  readWorkflowGraphLayout: Invoke<"read-workflow-graph-layout">;
  saveWorkflowGraphLayout: Invoke<"save-workflow-graph-layout">;
  listGraphExecutions: Invoke<"list-graph-executions">;
  readGraphExecution: Invoke<"read-graph-execution">;
  deleteGraphExecution: Invoke<"delete-graph-execution">;
  startGraphExecution: Invoke<"start-graph-execution">;
  stopGraphExecution: Invoke<"stop-graph-execution">;
  retryGraphAgent: Invoke<"retry-graph-agent">;
  delegateGraphTask: Invoke<"delegate-graph-task">;
  approveGraphDelegation: Invoke<"approve-graph-delegation">;
  addGraphAgent: Invoke<"add-graph-agent">;
  updateGraphAgent: Invoke<"update-graph-agent">;
  removeGraphAgent: Invoke<"remove-graph-agent">;
  addGraphEdge: Invoke<"add-graph-edge">;
  removeGraphEdge: Invoke<"remove-graph-edge">;
  listWorkflows: Invoke<"list-workflows">;
  workflowTemplates: Invoke<"workflow-templates">;
  planWorkflow: Invoke<"plan-workflow">;
  saveWorkflow: Invoke<"save-workflow">;
  deleteWorkflow: Invoke<"delete-workflow">;
  listWorkflowRuns: Invoke<"list-workflow-runs">;
  startWorkflow: Invoke<"start-workflow">;
  runWorkflowCommand: Invoke<"run-workflow-command">;
  stopWorkflow: Invoke<"stop-workflow">;
  continueWorkflow: Invoke<"continue-workflow">;
  decideWorkflow: Invoke<"workflow-decision">;
  openWorkflowFreebuff: Invoke<"open-workflow-freebuff">;
  copyWorkflowFreebuff: Invoke<"copy-workflow-freebuff">;
  submitWorkflowFreebuff: Invoke<"submit-workflow-freebuff">;
  smartSettings: Invoke<"smart-settings">;
  saveSmartSettings: Invoke<"save-smart-settings">;
  commitSettings: Invoke<"commit-settings">;
  saveCommitSettings: Invoke<"save-commit-settings">;
  agentRunSettings: Invoke<"agent-run-settings">;
  saveAgentRunSettings: Invoke<"save-agent-run-settings">;
  connectorQuotas: Invoke<"connector-quotas">;
  freebuffUsageTimer: Invoke<"freebuff-usage-timer">;
  usageHistory: Invoke<"usage-history">;
  usagePlan: Invoke<"usage-plan">;
  exportUsage: Invoke<"usage-export">;
  importUsage: Invoke<"usage-import">;
  recordManualUsage: Invoke<"usage-record-manual">;
  previewSmart: Invoke<"preview-smart">;
  startSmart: Invoke<"start-smart">;
  messageSmart: Invoke<"message-smart">;
  answerSmart: Invoke<"answer-smart">;
  selectSmartWorker: Invoke<"select-smart-worker">;
  resumeSmart: Invoke<"resume-smart">;
  rerouteSmart: Invoke<"reroute-smart">;
  openSmartFreebuff: Invoke<"open-smart-freebuff">;
  copySmartFreebuff: Invoke<"copy-smart-freebuff">;
  replySmartFreebuff: Invoke<"reply-smart-freebuff">;
  freebuffTerminalInput: Invoke<"freebuff-terminal-input">;
  resizeFreebuffTerminal: Invoke<"resize-freebuff-terminal">;
  closeFreebuffTerminal: Invoke<"close-freebuff-terminal">;
  runtimeRun: Invoke<"runtime-run">;
  runtimeList: Invoke<"runtime-list">;
  runtimeCancel: Invoke<"runtime-cancel">;
  mcpSetupStatus: Invoke<"mcp-setup-status">;
  setupCodexMcp: Invoke<"mcp-setup-codex">;
  copyMcpSetupCommand: Invoke<"copy-mcp-setup-command">;
  setupFreebuffMcp: Invoke<"mcp-setup-freebuff">;
  copyFreebuffMcpConfig: Invoke<"copy-mcp-freebuff-config">;
  listDocumentTree: Invoke<"documents-list-tree">;
  readDocumentOverview: Invoke<"documents-read-overview">;
  readDocument: Invoke<"documents-read">;
  writeDocument: Invoke<"documents-write">;
  createDocumentFolder: Invoke<"documents-create-folder">;
  createDocumentFile: Invoke<"documents-create-document">;
  renameDocument: Invoke<"documents-rename">;
  moveDocument: Invoke<"documents-move">;
  deleteDocument: Invoke<"documents-delete">;
  refreshDocumentOverview: Invoke<"documents-refresh-overview">;
  searchDocuments: Invoke<"documents-search">;
  sendDocumentChat: Invoke<"document-chat-send">;
  applyDocumentChat: Invoke<"document-chat-apply">;
  discardDocumentChat: Invoke<"document-chat-discard">;
  undoDocumentChat: Invoke<"document-chat-undo">;
  documentChatHistory: Invoke<"document-chat-history">;
  documentChatPending: Invoke<"document-chat-pending">;
  onDocumentChanged(callback: (event: DocumentChangeEvent) => void): () => void;
  onRuntimeRun(callback: (event: { runId: string }) => void): () => void;
  onFreebuffTerminal(callback: (event: FreebuffTerminalEvent) => void): () => void;
  onRunChanged(callback: (run: Run) => void): () => void;
  onWorkflowChanged(callback: (change: WorkflowChange) => void): () => void;
  onGraphChanged(callback: (change: GraphChange) => void): () => void;
}
