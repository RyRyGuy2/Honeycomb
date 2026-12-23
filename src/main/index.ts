import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, Notification, protocol, safeStorage, session, shell } from "electron";
import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { claude, CLAUDE_SIGNED_OUT, claudeModelCatalog, claudeSignedIn, parseClaudeModel } from "../providers/claude.js";
import { listCodexModels } from "../providers/codex-models.js";
import { parseCodexModel } from "../providers/codex.js";
import { listHttpChatModels, streamHttpChat, type ChatMessage } from "../providers/http-chat.js";
import { checkProvider, configureManagedConnectorPaths, inspectProviders, providerEnvironment, providers, resolveExecutable } from "../providers/index.js";
import { createConnectorSetup } from "../service/connector-setup.js";
import { zoomShortcut } from "./zoom.js";
import { installOpenCodeRelease, managedOpenCodePath, openCodeRelease } from "../providers/opencode-install.js";
import { listOpenCodeEfforts, listOpenCodeModels, testOpenCode } from "../providers/opencode-models.js";
import { opencode, parseOpenCodeModel } from "../providers/opencode.js";
import { parseEffort } from "../providers/stream.js";
import { createChatProfileStore, parseChatModel } from "../service/chat-profiles.js";
import { createConnectorPreferences } from "../service/connector-preferences.js";
import {
  CONNECTOR_TEST_TIMEOUT_MS, connectorTestErrorResult, connectorTestMode, connectorTestPrompt, connectorTestSummary,
} from "../service/connector-smoke.js";
import { createAgentGraphStore, migrateSavedWorkflows } from "../service/agent-graphs.js";
import { createAgentGraphExecutions } from "../service/agent-graph-execution.js";
import { createCheckpointStore } from "../service/checkpoints.js";
import { createDocumentStore } from "../service/document-store.js";
import { createDocumentChat } from "../service/document-chat.js";
import { applyFactoryReset, requestFactoryReset } from "../service/factory-reset.js";
import { applyPendingRestore, createBackups } from "../service/backups.js";
import { requireReasonableRequest } from "../service/request-size.js";
import { createRunNotices } from "../service/run-notices.js";
import { createAppLog } from "../service/app-log.js";
import { openAccounts } from "../service/accounts.js";
import { createAppSettings } from "../service/updates.js";
import { parseProfile } from "../shared/app-info.js";
import { accountStatus, loadGoogleSignIn, registerAccountHandlers } from "./account-handlers.js";
import { registerAppHandlers, watchForCrashes, watchWindow } from "./app-handlers.js";
import { runProcess } from "../service/process.js";
import { FREEBUFF_EXPORT_PATTERN, configureManagedFreebuff, findFreebuffCommand, findFreebuffTerminal, findFreebuffTranscript, openFreebuffTerminal, readFreebuffTranscript, readSavedFreebuffExchange, readSavedFreebuffExchanges } from "../service/freebuff.js";
import { createFreebuffSessions } from "../service/freebuff-session.js";
import { createFreebuffMcpSetup } from "../service/freebuff-mcp-setup.js";
import { findFreecodeTerminal } from "../service/freecode.js";
import { createFreebuffHelper } from "./freebuff-helper.js";
import { createConnectorQuotas, quotaWarning } from "../service/connector-quota.js";
import { estimatedQuota } from "../service/usage-budgets.js";
import { createUsageLedger } from "../service/usage-ledger.js";
import { createUsageStore } from "../service/usage-store.js";
import { createUsageCollector } from "../service/usage-collector.js";
import { dailyModels, decorateQuota } from "../service/usage-insights.js";
import { rollupCsv } from "../shared/usage-journal.js";
import type { HistoryQuery } from "../shared/usage-journal.js";
import { allClaudeSessionIds, claudeSessionIds, deleteClaudeSessions, findClaudeSessions } from "../service/claude-sessions.js";
import { createRunService } from "../service/runs.js";
import { createSmartWorkflows } from "../service/smart-workflow.js";
import { parseSmartSettings } from "../service/smart-routing.js";
import { ensureRuntime, readOwnerToken, stopRuntime, type RuntimeHandle } from "../runtime/launcher.js";
import { callRuntime, runtimeEndpointPath } from "../runtime/ipc.js";
import { CONNECTOR_DEFAULT_MODEL, type RuntimeRunView } from "../shared/runtime.js";
import { codexMcpAddArgs, codexMcpGetArgs, codexMcpRemoveArgs, formatArgv, type McpLaunchSpec, type McpSetupStatus } from "../shared/mcp-setup.js";
import { guardPolicyWrite } from "../service/routing-policy-store.js";
import { parseContinuousRequest } from "../shared/continuous.js";
import type { SmartCatalogEntry } from "../service/smart-routing.js";
import { createWorkflowRunner } from "../service/workflow-runner.js";
import { MAX_PLAN_GOAL, plannerModels, workflowPlanPrompt, workflowPlanReply } from "../service/workflow-planner.js";
import type { PlannerCatalog } from "../service/workflow-planner.js";
import { createWorkflowRunStore } from "../service/workflow-runs.js";
import { createWorkflowStore } from "../service/workflows.js";
import { createWorkspaceStore } from "../service/workspace.js";
import { createWorktreeManager, samePath } from "../service/worktree.js";
import { parseAgentRunSettings, validateAgentRunSettings } from "../shared/agent-runs.js";
import { builtinGraphs } from "../shared/agent-graph.js";
import { parseCommitSettings } from "../shared/commit-attribution.js";
import type { CliProviderId, Connector, ConnectorTestResult, DocumentChangeEvent, FreebuffContext, GraphChange, IpcCalls, ProjectFolder, Run, SmartRunRequest, SmartSettings, WorkflowChange, WorkflowDefinition, WorkspaceMode } from "../shared/contracts.js";
import { CLI_PROVIDER_IDS } from "../shared/contracts.js";
import { isFreeAgentId, isEditOnlyAgent } from "../shared/free-agents.js";
import { listFreeAgentModels } from "../providers/free-agent-models.js";
import { conversationContext, runMode } from "../shared/conversations.js";
import { checkpointContinuationSource, checkpointFromRun } from "../shared/checkpoints.js";
import type { Checkpoint, CheckpointQuotaRisk } from "../shared/checkpoints.js";
import { MAX_CONTINUATION_BRIEF, buildContinuationPacket, continuationSource } from "../shared/continuation.js";
import { isCliProvider, supportsWorktreeEditing } from "../shared/editing.js";
import { asRecord } from "../shared/records.js";
import { boundedText, builtinWorkflows, isWorkflowId, MAX_FREEBUFF_REPLY, runSummary, resolveWorkflowCommand, validateWorkflow, workflowRequiresProject } from "../shared/workflows.js";
import { workflowGraph } from "../shared/workflow-graph.js";
import type { WorkflowGraphScope } from "../shared/workflow-graph.js";

/** `--profile=dev` runs a separate copy with its own data, so testing never touches real chats. */
const profile = parseProfile(app.commandLine.getSwitchValue("profile"));
if (profile) app.setPath("userData", join(app.getPath("appData"), `Honeycomb-${profile}`));
/** Each account's data has its own folder. It is chosen here, before anything opens a file in it. */
const accounts = (() => {
  try {
    return openAccounts(app.getPath("userData"));
  } catch (error) {
    dialog.showErrorBox("Honeycomb could not read its list of accounts",
      `${error instanceof Error ? error.message : String(error)}\n\nYour chats have not been changed. The list is accounts.json in:\n${app.getPath("userData")}`);
    process.exit(1);
  }
})();
mkdirSync(accounts.folder(), { recursive: true });
app.setPath("userData", accounts.folder());
const google = loadGoogleSignIn();
const appLog = createAppLog(() => join(app.getPath("userData"), "honeycomb.log"));
watchForCrashes(appLog);
/** Two copies with the same data would overwrite each other's chats. The first one comes forward instead. */
const isOnlyCopy = app.requestSingleInstanceLock();
if (!isOnlyCopy) app.exit(0);

const APP_URL = "honeycomb://app/";
const APP_ICON = fileURLToPath(new URL("./honeycomb-icon.png", import.meta.url));
const RENDERER_ASSETS = new Map<string, readonly [filename: string, contentType: string]>([
  ["/", ["index.html", "text/html"]],
  ["/styles.css", ["styles.css", "text/css"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/xterm.js", ["xterm.js", "text/javascript"]],
  ["/xterm.css", ["xterm.css", "text/css"]],
  ["/markdown-it.js", ["markdown-it.js", "text/javascript"]],
  ["/honeycomb-logo.svg", ["honeycomb-logo.svg", "image/svg+xml"]],
]);
const CONTENT_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-elem 'self' 'unsafe-inline'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

let mainWindow: BrowserWindow | undefined;
let folder: ProjectFolder | undefined;
let projects: ProjectFolder[] = [];
let mode: WorkspaceMode = "code";
let quitting = false;
let resetting = false;
let pendingMutations = 0;
const readOnlyCalls = new Set<keyof IpcCalls>([
  "state", "inspect-providers", "chat-profiles", "list-models", "list-opencode-efforts",
  "review-freebuff", "list-workflows", "workflow-templates", "list-workflow-runs", "list-checkpoints",
  "list-agent-graphs", "read-agent-graph", "read-agent-graph-layout", "graph-templates",
  "read-workflow-graph-layout", "list-graph-executions", "read-graph-execution",
  "smart-settings", "commit-settings", "agent-run-settings", "connector-quotas", "connector-setup-info", "usage-history",
  "runtime-run", "runtime-list", "mcp-setup-status", "usage-plan",
  "app-info", "sign-in", "cancel-sign-in", "check-updates", "backup-status", "legal-document", "report-error",
  "documents-list-tree", "documents-read-overview", "documents-read", "documents-search",
  "document-chat-history", "document-chat-pending",
]);
let kiloFreeOnly = true;
const selectedModels = Object.fromEntries(CLI_PROVIDER_IDS.map((id) => [id, ""])) as Record<CliProviderId, string>;
const modelParsers = {
  codex: parseCodexModel, opencode: parseOpenCodeModel, claude: parseClaudeModel,
  antigravity: parseChatModel, "github-copilot": parseChatModel, freecode: parseChatModel,
  kilo: parseChatModel, kiro: parseChatModel, codebuddy: parseChatModel, junie: parseChatModel,
  cline: parseChatModel, darce: parseChatModel, cursor: parseChatModel, devin: parseChatModel,
  vibe: parseChatModel, omi: parseChatModel, alysis: parseChatModel, clixad: parseChatModel, hermes: parseChatModel, nous: parseChatModel,
};
let downloading: Promise<void> | undefined;
const connectorAbort = new AbortController();
const quotas = createConnectorQuotas(connectorAbort.signal);
const connectorJobs = new Set<Promise<unknown>>();
const getOpenCodePath = () => managedOpenCodePath(app.getPath("userData"));
const modelFile = (providerId: CliProviderId) => join(app.getPath("userData"), `${providerId}-model`);
const workspace = createWorkspaceStore(() => join(app.getPath("userData"), "workspace.json"));
const checkpoints = createCheckpointStore(() => join(app.getPath("userData"), "checkpoints.json"));
const checkpointTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** A quota warning stays on the run's checkpoints until the run finishes. */
const runQuotaRisks = new Map<string, CheckpointQuotaRisk>();
/** A warning is raised once per run and quota window, while the run can still be stopped. */
const quotaWarningsRaised = new Set<string>();

function checkpointGoal(run: Run) {
  return (run.conversationId ? runs.conversation(run.conversationId)[0]?.prompt : undefined) ?? run.prompt;
}

/** Planner and workflow steps already have durable run records, so they are not duplicated here. */
function saveCheckpoint(run: Run) {
  if (run.connectorTest || run.workflowPlanner || run.workflowRunId) return;
  const timer = checkpointTimers.get(run.id);
  if (timer) clearTimeout(timer);
  checkpointTimers.delete(run.id);
  const checkpoint = checkpointFromRun(run, checkpointGoal(run));
  const risk = runQuotaRisks.get(run.id);
  void checkpoints.save(risk ? { ...checkpoint, quotaRisk: risk } : checkpoint);
  if (run.finishedAt) runQuotaRisks.delete(run.id);
}

function checkpointFileName(checkpoint: Checkpoint) {
  return (checkpoint.task.split("\n")[0] ?? "honeycomb-handoff").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "honeycomb-handoff";
}

function scheduleCheckpoint(run: Run) {
  if (run.connectorTest || run.workflowPlanner || run.workflowRunId) return;
  const existing = checkpointTimers.get(run.id);
  if (existing) clearTimeout(existing);
  checkpointTimers.set(run.id, setTimeout(() => saveCheckpoint(run), 4_000));
}
function credentialStore(unreadable: string) {
  return {
    encrypt(key: string) {
      if (!safeStorage.isEncryptionAvailable() || (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")) {
        throw new Error("Enable your system credential store before saving an API key or turning on backups.");
      }
      return safeStorage.encryptString(key).toString("base64");
    },
    decrypt(key: string) {
      try {
        return safeStorage.decryptString(Buffer.from(key, "base64"));
      } catch {
        throw new Error(unreadable);
      }
  },
  };
}
const chatProfiles = createChatProfileStore(() => join(app.getPath("userData"), "chat-connections.json"),
  credentialStore("Could not unlock the saved API key. Enter it again in Connectors."));
const backups = createBackups({
  root: () => app.getPath("userData"),
  protect: credentialStore("Could not unlock the backup key. Turn on backups again with a passphrase."),
});
const appSettings = createAppSettings({
  filename: () => join(app.getPath("userData"), "app-settings.json"), version: app.getVersion(),
  // A development build is updated with Git.
  automatic: app.isPackaged,
});
const connectorPreferences = createConnectorPreferences(() => join(app.getPath("userData"), "connector-preferences.json"));
const commitSettingsPath = () => join(app.getPath("userData"), "commit-settings.json");
let commitSettings = parseCommitSettings(undefined);
const agentRunSettingsPath = () => join(app.getPath("userData"), "agent-runs.json");
let agentRunSettings = parseAgentRunSettings(undefined);
const worktrees = createWorktreeManager(
  () => join(app.getPath("userData"), "worktrees"),
  () => { void workspace.save(workspaceState()); },
  () => commitSettings,
);
function send(channel: string, value: unknown) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, value);
}

const usageLedger = createUsageLedger(() => join(app.getPath("userData"), "usage-ledger.json"));
const usageStore = createUsageStore(() => join(app.getPath("userData"), "usage-journal.jsonl"), () => join(app.getPath("userData"), "usage-backups"));
const usageCollector = createUsageCollector(usageStore);
const runs = createRunService((run) => {
  usageLedger.recordRun(run);
  // Usage is journaled while a run streams, not only at its start and end.
  try { usageCollector.recordRun(run); } catch (error) { console.error("Could not journal usage", error); }
  if (run.revision === 1 || run.finishedAt) void usageLedger.save().catch(() => undefined);
  send("honeycomb:run-changed", run);
  // Connector tests live only in memory so they never clutter saved history or checkpoints.
  if (!run.connectorTest) {
    if (run.revision === 1 || run.finishedAt) void workspace.save(workspaceState());
    if (run.revision === 1 || run.finishedAt) saveCheckpoint(run);
    else scheduleCheckpoint(run);
  }
  if (run.finishedAt) {
    for (const key of quotaWarningsRaised) if (key.startsWith(`${run.id}:`)) quotaWarningsRaised.delete(key);
  }
}, (providerId) => ({
  executable: providerId === "opencode" ? getOpenCodePath() : undefined,
  model: selectedModels[providerId],
}), worktrees, (id, selected) => {
  const profile = chatProfiles.find(id);
  if (!profile) return;
  const model = parseChatModel(selected ?? "") || profile.model || profile.manualModel || "";
  if (!model) throw new Error("Choose a model before sending.");
  const connection = chatProfiles.connection(id);
  return {
    id: profile.id, name: profile.name,
    stream: (_run, messages, signal, receive) =>
      streamHttpChat(connection, model, messages, AbortSignal.any([signal, AbortSignal.timeout(300_000)]), receive),
  };
}, {
  // Ordinary chats, graph agents and workflow steps share the owner's limit. Code runs may overlap
  // in their own worktrees.
  parallelRuns: () => agentRunSettings.maxConcurrentRuns,
  parallelCode: true,
  isProviderAvailable: (id) => !connectorPreferences.isHidden(id),
});
/** A limit that is close is worth a desktop notification, not just a transcript line. */
function notifyQuotaWarning(message: string) {
  try {
    if (!Notification.isSupported()) return;
    const notice = new Notification({ title: "Running low on connector quota", body: message });
    notice.on("click", () => { mainWindow?.show(); mainWindow?.focus(); });
    notice.on("close", () => orchestratorNotifications.delete(notice));
    orchestratorNotifications.add(notice);
    notice.show();
  } catch (error) {
    console.error("Could not show the connector quota notification", error);
  }
}

/**
 * Warns before a plain run reaches a provider limit, so it can be stopped and resumed.
 * Unknown or stale quota says nothing rather than implying unlimited headroom.
 */
async function checkQuotaWarnings() {
  if (!app.isReady() || quitting || resetting) return;
  for (const run of runs.history()) {
    if (run.status !== "running" || run.connectorTest || run.workflowPlanner || run.workflowRunId || run.graphExecutionId) continue;
    if (run.providerId !== "codex" && run.providerId !== "opencode") continue;
    const quota = await quotas.get(run.providerId).catch(() => undefined);
    const warning = quotaWarning(quota, run.modelOverride || run.model || selectedModels[run.providerId] || "");
    if (!warning) continue;
    const key = `${run.id}:${warning.windowId}`;
    if (quotaWarningsRaised.has(key)) continue;
    quotaWarningsRaised.add(key);
    const message = `${warning.remainingPercent}% of ${warning.label} remains. Honeycomb saved a checkpoint; stop before the limit, then resume it with another connector.`;
    runQuotaRisks.set(run.id, { remainingPercent: warning.remainingPercent, label: warning.label, message });
    runs.notice(run.id, message);
    const current = runs.runById(run.id);
    if (current) saveCheckpoint(current);
    notifyQuotaWarning(message);
  }
}

setInterval(() => { void checkQuotaWarnings(); }, 60_000).unref();

const workflowStore = createWorkflowStore(() => app.getPath("userData"));
const agentGraphs = createAgentGraphStore(() => app.getPath("userData"));
const graphJobs = new Set<Promise<unknown>>();
function trackGraphJob<T>(job: Promise<T>) {
  graphJobs.add(job);
  const remove = () => graphJobs.delete(job);
  void job.then(remove, remove);
  return job;
}
const graphExecutions = createAgentGraphExecutions({
  runs,
  graphs: agentGraphs,
  worktrees: { create: (repository) => worktrees.create(repository) },
  save: (execution) => trackGraphJob(agentGraphs.saveExecution(execution)).then(() => undefined),
  publish: (execution) => send("honeycomb:graph-changed", { type: "execution", execution } satisfies GraphChange),
  currentFolder: () => folder,
});
const workflowRunStore = createWorkflowRunStore(() => join(app.getPath("userData"), "workflow-runs.json"));
const smartRunStore = createWorkflowRunStore(() => join(app.getPath("userData"), "smart-runs.json"));
const smartSettingsPath = () => join(app.getPath("userData"), "smart-settings.json");
let smartSettings = parseSmartSettings(undefined);
let settingsWrites = Promise.resolve();
const freebuffHelper = createFreebuffHelper();
const freebuffTerminalRuns = new Map<string, string>();
const freebuffSessions = createFreebuffSessions({
  copy: (text) => clipboard.writeText(text),
  send: (event) => {
    send("honeycomb:freebuff-terminal", event);
    const runId = freebuffTerminalRuns.get(event.id);
    if (!runId) return;
    if (event.state === "copied" || event.state === "clipboard-error") {
      freebuffHelper.show(event.state === "copied" ? "task" : "task-error", runId);
      if (event.state === "copied") {
        try {
          if (Notification.isSupported()) {
            const notice = new Notification({ title: "Freebuff task copied", body: "Select the model, then paste and send the task in Freebuff." });
            notice.on("click", () => showSmartWorkflow(runId));
            notice.on("close", () => orchestratorNotifications.delete(notice));
            orchestratorNotifications.add(notice);
            notice.show();
          }
        } catch (error) { console.error("Could not show the Freebuff task notification", error); }
      }
    }
    if (event.state === "closed") {
      try {
        if (smartWorkflows.find(runId)) smartWorkflows.usageTimer(runId, false);
        else {
          const run = workflowRuns.find(runId);
          const step = run?.steps.find((step) => step.status === "waiting" && run.definition.steps.some((definition) => definition.id === step.stepId && definition.kind === "agent" && definition.providerId === "freebuff"));
          if (step) workflowRuns.usageTimer(runId, step.stepId, false);
        }
      } catch { /* The handoff may already have finished. */ }
      freebuffTerminalRuns.delete(event.id);
    }
  },
});
const smartNotifications = new Map<string, Notification>();
const workflowNotifications = new Map<string, Notification>();
const orchestratorNotifications = new Set<Notification>();

function showSmartWorkflow(runId: string) {
  mainWindow?.show();
  mainWindow?.focus();
  send("honeycomb:workflow-changed", { type: "open", runId } satisfies WorkflowChange);
}
const workflowRuns = createWorkflowRunner({
  runs,
  save: (records) => { void workflowRunStore.save(records); },
  publish(run) {
    usageLedger.recordWorkflow(run);
    usageCollector.recordWorkflow({ ...run, steps: [...(run.previousAttempts ?? []), ...run.steps] });
    void usageLedger.save().catch(() => undefined);
    if (run.status !== "waiting" || !run.steps.some((step) => step.status === "waiting" && run.definition.steps.some((definition) => definition.id === step.stepId && definition.kind === "agent" && definition.providerId === "freebuff"))) {
      workflowNotifications.get(run.id)?.close();
      workflowNotifications.delete(run.id);
      freebuffHelper.close(run.id);
    }
    send("honeycomb:workflow-changed", { type: "run", run } satisfies WorkflowChange);
  },
  onFreebuffHandoff(prompt, runId) {
    let copied = false;
    try {
      clipboard.writeText(prompt);
      copied = true;
    } catch (error) {
      console.error("Could not copy the Freebuff workflow prompt", error);
    }
    if (copied) freebuffHelper.show("workflow", runId);
    try {
      if (!Notification.isSupported()) return;
      const notice = new Notification({
        title: "Workflow waiting for Freebuff",
        body: copied ? "Prompt copied. Paste and send it in Freebuff, then return with the reply."
          : "Open the workflow run to copy the prompt, then send it in Freebuff.",
      });
      notice.on("click", () => showSmartWorkflow(runId));
      notice.on("close", () => workflowNotifications.delete(runId));
      workflowNotifications.set(runId, notice);
      notice.show();
    } catch (error) {
      console.error("Could not show the Freebuff workflow notification", error);
    }
  },
});

const smartWorkflows = createSmartWorkflows({
  runs,
  available: smartCatalog,
  openCodeEfforts: smartOpenCodeEfforts,
  canStart: () => !workflowRuns.hasActiveRun() && !quitting && !resetting,
  save: (records) => smartRunStore.save(records),
  publish(run) {
    usageLedger.recordWorkflow(run);
    usageCollector.recordWorkflow({ ...run, steps: [...(run.previousAttempts ?? []), ...run.steps] });
    void usageLedger.save().catch(() => undefined);
    if (run.smart?.continuous && run.status !== "running" && run.status !== "stopping") {
      void checkpoints.saveContinuous(run).catch((error) => console.error("Could not save continuous checkpoint", error));
    }
    if (run.smart?.pending?.kind !== "freebuff") {
      smartNotifications.get(run.id)?.close();
      smartNotifications.delete(run.id);
      freebuffHelper.close(run.id);
    }
    send("honeycomb:workflow-changed", { type: "run", run } satisfies WorkflowChange);
  },
  notify(run) {
    try {
      if (!Notification.isSupported()) return;
      const notice = new Notification({
        title: run.smart?.pending?.kind === "freebuff" ? "Smart workflow waiting for Freebuff" : "Choose a model to continue",
        body: run.smart?.pending?.kind === "question" ? run.smart.pending.question : "Open Honeycomb when you’re ready to choose the model and send the task.",
      });
      notice.on("click", () => showSmartWorkflow(run.id));
      notice.on("close", () => smartNotifications.delete(run.id));
      smartNotifications.set(run.id, notice);
      notice.show();
    } catch (error) {
      console.error("Could not show the Smart Freebuff notification", error);
    }
  },
  notifyOrchestratorSwitch(run, from, to) {
    try {
      if (!Notification.isSupported()) return;
      const previous = `${from.connector} · ${from.model || "CLI default"}`;
      const replacement = `${to.connector} · ${to.model || "CLI default"}`;
      const notice = new Notification({
        title: "Smart workflow switched orchestrators",
        body: `${previous} reached its usage limit. Continuing with ${replacement}.`,
      });
      notice.on("click", () => showSmartWorkflow(run.id));
      notice.on("close", () => orchestratorNotifications.delete(notice));
      orchestratorNotifications.add(notice);
      notice.show();
    } catch (error) {
      console.error("Could not show the Smart quota notification", error);
    }
  },
  async inspectChanges(run) {
    const record = worktrees.find(run.worktree?.id ?? "");
    if (!record) throw new Error("The workflow worktree could not be inspected.");
    const diff = await worktrees.diff(record);
    return diff.files.length ? diff.files.slice(0, 12).map((file) => `${file.status} ${file.path}`).join(", ") : "No changes.";
  },
});

/**
 * The background runtime owns MCP jobs. The desktop starts it with saved policy but never stops it
 * when a window closes; only the runtime's explicit shutdown call ends accepted work.
 */
const runtimeDataDir = () => join(app.getPath("userData"), "runtime");
let runtimeHandle: RuntimeHandle | undefined;
let runtimeConfigRevision = 0;
const runtimeNotifications = new Set<Notification>();
const runNotices = createRunNotices();
let pollingRuntime = false;

async function runtimeHandleReady(): Promise<RuntimeHandle> {
  runtimeHandle ??= await ensureRuntime({ dataDir: runtimeDataDir() });
  return runtimeHandle;
}

async function runtimeCall(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const handle = await runtimeHandleReady();
  return callRuntime({ path: handle.endpoint }, handle.token, method, params);
}

/** The desktop, its MCP adapter and the runtime share one data folder and launch command. */
function mcpLaunchSpec(): McpLaunchSpec {
  return {
    command: process.execPath,
    args: [join(app.getAppPath(), "dist", "mcp", "server.js")],
    env: { ELECTRON_RUN_AS_NODE: "1", HONEYCOMB_RUNTIME_DATA_DIR: runtimeDataDir() },
  };
}

const freebuffMcp = createFreebuffMcpSetup({
  home: () => homedir(),
  launch: mcpLaunchSpec,
  detectCli: async () => {
    if (process.platform !== "win32") {
      return { found: false, detail: "Freebuff CLI detection is available on Windows; setup still writes the shared config." };
    }
    try {
      await findFreebuffCommand();
      return { found: true };
    } catch (error) {
      return { found: false, detail: error instanceof Error ? error.message : String(error) };
    }
  },
});

async function setupFreebuffMcp(): Promise<McpSetupStatus> {
  await runtimeHandleReady();
  await freebuffMcp.setup();
  const status = await mcpSetupStatus();
  if (!status.freebuff.configured) {
    throw new Error(status.freebuff.detail || "Freebuff did not keep the Honeycomb MCP entry.");
  }
  return status;
}

async function runCodexMcp(args: string[]): Promise<{ code: number | null; output: string }> {
  const provider = providers.get("codex");
  if (!provider) throw new Error("The Codex connector is not available in this build.");
  const executable = await resolveExecutable(provider);
  if (!executable) throw new Error("The Codex CLI was not found. Install it, then try again.");
  const result = await runProcess({
    file: executable.file,
    args: [...executable.args, ...args],
    env: providerEnvironment(provider),
    timeoutMs: 20_000,
    outputLimit: 100_000,
    stderrLimit: 20_000,
  });
  if (result.stopped) throw new Error(`Codex did not answer in time (${result.stopped}).`);
  if (result.error) throw new Error(result.error);
  return { code: result.code, output: `${result.output}\n${result.stderr}`.trim() };
}

async function mcpSetupStatus(): Promise<McpSetupStatus> {
  const launch = mcpLaunchSpec();
  const status: McpSetupStatus = {
    dataDir: runtimeDataDir(),
    entry: launch.args[0] ?? "",
    runtimeRunning: false,
    codex: { found: false, configured: false },
    freebuff: await freebuffMcp.status(),
    setupCommand: mcpSetupCommand(),
  };
  try {
    const report = await runtimeCall("runtime_status") as { pid?: unknown };
    status.runtimeRunning = typeof report.pid === "number";
  } catch { /* The runtime can be starting or unavailable. */ }
  try {
    status.codex.found = Boolean(await resolveExecutable(providers.get("codex")!));
  } catch (error) {
    status.codex.detail = error instanceof Error ? error.message : String(error);
  }
  if (status.codex.found) {
    try {
      const result = await runCodexMcp(codexMcpGetArgs("honeycomb"));
      status.codex.configured = result.code === 0;
      if (!status.codex.configured) status.codex.detail = "The honeycomb entry is not in Codex yet.";
    } catch (error) {
      status.codex.detail = error instanceof Error ? error.message : String(error);
    }
  } else if (!status.codex.detail) {
    status.codex.detail = "The Codex CLI was not found.";
  }
  return status;
}

/** The setup command is built here, so the renderer never supplies clipboard text. */
function mcpSetupCommand(): string {
  return `codex ${formatArgv(codexMcpAddArgs("honeycomb", mcpLaunchSpec()))}`;
}

async function setupCodexMcp(): Promise<McpSetupStatus> {
  await runtimeHandleReady();
  const launch = mcpLaunchSpec();
  // Replace an older entry, including one that carries a stale app-bridge token.
  await runCodexMcp(codexMcpRemoveArgs("honeycomb")).catch(() => undefined);
  const added = await runCodexMcp(codexMcpAddArgs("honeycomb", launch));
  if (added.code !== 0) {
    throw new Error(added.output || "Codex did not accept the Honeycomb MCP entry.");
  }
  const status = await mcpSetupStatus();
  if (!status.codex.configured) {
    throw new Error(status.codex.detail || "Codex did not save the Honeycomb MCP entry.");
  }
  return status;
}

/** The runtime reads the same saved policy the desktop shows. A revision never goes backwards. */
async function syncRuntimeConfig(): Promise<void> {
  try {
    const catalog = await smartCatalog(smartSettings).catch(() => []);
    // A route exists only for a connector that discovery found. A saved model alone must not make
    // a missing CLI look available. Freecode is interactive-only and Freebuff is a handoff.
    const detected = new Set(catalog.map((entry) => entry.connector));
    const connectors = catalog.filter((entry) => isCliProvider(entry.connector) && entry.connector !== "freecode")
      .flatMap((entry) => {
        const models = entry.catalog.models.filter((model) => model.available).map((model) => model.id);
        return [{ connector: entry.connector, models: models.length ? models : [CONNECTOR_DEFAULT_MODEL],
          edit: supportsWorktreeEditing(entry.connector), coordinate: !isEditOnlyAgent(entry.connector), billing: "unknown" }];
      });
    for (const strength of smartSettings.strengths) {
      if (!isCliProvider(strength.connector) || strength.connector === "freecode" || !strength.model) continue;
      if (!detected.has(strength.connector)) continue;
      const entry = connectors.find((candidate) => candidate.connector === strength.connector);
      if (!entry || entry.models.includes(strength.model)) continue;
      entry.models.push(strength.model);
    }
    const allowed = connectors.flatMap((entry) => entry.models.map((model) => `${entry.connector}/${model}`));
    const policy = smartSettings.routingPolicy;
    const workerRoutes = policy?.workerRoutes.filter((route) => allowed.includes(route)) ?? allowed;
    // Coordinator routes must be able to plan and review. An editing-only adapter cannot.
    const coordinatorCapable = (route: string) => {
      const connector = route.slice(0, route.indexOf("/"));
      return connectors.some((entry) => entry.connector === connector && entry.coordinate === true);
    };
    const coordinatorRoutes = (policy?.coordinatorRoutes.filter((route) => allowed.includes(route)) ?? workerRoutes)
      .filter(coordinatorCapable);
    const budgets = (smartSettings.usageBudgets ?? []).map((budget) => ({
      connector: budget.connector, model: budget.model || "*", limit: budget.limit, unit: budget.unit,
      used: budget.used, since: budget.since, period: budget.period,
      ...(budget.resetsAt ? { resetsAt: budget.resetsAt } : {}),
    }));
    runtimeConfigRevision = Math.max(runtimeConfigRevision + 1, Date.now());
    await mkdir(runtimeDataDir(), { recursive: true });
    const file = join(runtimeDataDir(), "config.json");
    await writeFile(`${file}.tmp`, JSON.stringify({
      schemaVersion: 1, revision: runtimeConfigRevision,
      allowedProjects: projects.map((project) => project.path),
      connectors,
      // The runtime uses the same managed installs the desktop discovers, including a downloaded OpenCode.
      managedConnectorRoot: app.getPath("userData"),
      ...(getOpenCodePath() ? { managedOpenCode: getOpenCodePath()! } : {}),
      coordinatorRoutes,
      workerRoutes,
      maxConcurrentAssignments: agentRunSettings.maxConcurrentRuns,
      workerDefaultMode: agentRunSettings.workerDefaultMode,
      maxAssignmentsPerRun: 12,
      maxAttemptsPerAssignment: 2,
      leaseMs: 120_000,
      externalClaimWindowMs: 5_000,
      budgets,
    }), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    if (runtimeHandle) await runtimeCall("reload_config").catch(() => undefined);
  } catch (error) {
    console.error("Could not publish the runtime configuration", error);
  }
}

function notifyRuntimeRun(run: RuntimeRunView): void {
  if (!Notification.isSupported()) return;
  const title = run.status === "completed" ? "Honeycomb run completed"
    : run.status === "failed" ? "Honeycomb run failed"
      : run.status === "waiting" ? "Honeycomb needs attention" : "Honeycomb run interrupted";
  const body = `${run.goal.slice(0, 120)} — ${run.reason ?? run.summary ?? run.status}`;
  const notice = new Notification({ title, body });
  notice.on("click", () => openRuntimeRun(run.runId));
  notice.on("close", () => runtimeNotifications.delete(notice));
  runtimeNotifications.add(notice);
  notice.show();
}

async function pollRuntimeRuns(): Promise<void> {
  // Polling must not start a runtime that is still starting, or one that a reset just stopped.
  if (!runtimeHandle || pollingRuntime || resetting || quitting) return;
  pollingRuntime = true;
  try {
    for (const run of runNotices(await runtimeCall("list_runs", { limit: 20 }) as RuntimeRunView[])) notifyRuntimeRun(run);
  } catch { /* The runtime may be updating. */ } finally {
    pollingRuntime = false;
  }
}

function openRuntimeRun(runId?: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  const window = mainWindow;
  if (!window) return;
  const reveal = () => {
    if (runId) send("honeycomb:runtime-run", { runId });
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };
  if (window.webContents.isLoading()) window.webContents.once("did-finish-load", reveal);
  else reveal();
}

function handleRuntimeLink(value: string): void {
  const runId = value.startsWith("honeycomb://runs/")
    ? /^honeycomb:\/\/runs\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/.exec(value)?.[1]
    : undefined;
  if (runId) openRuntimeRun(runId);
  else openRuntimeRun();
}

function workflowIsBusy() {
  return workflowRuns.hasActiveRun() || smartWorkflows.busy() || graphExecutions.hasActive();
}

/** Saved and Smart workflows start each step exclusively, so a chat waits while one runs. */
function workflowRunIsActive() {
  return workflowRuns.hasActiveRun() || smartWorkflows.busy();
}

async function workflowGraphScope(value: unknown): Promise<{ scope: WorkflowGraphScope; agentIds: string[] }> {
  const raw = asRecord(value);
  if (!raw || Object.keys(raw).some((key) => key !== "kind" && key !== "id") ||
      (raw.kind !== "workflow" && raw.kind !== "run") || typeof raw.id !== "string" ||
      !/^[a-z0-9][a-z0-9-]{0,127}$/i.test(raw.id)) throw new Error("Invalid graph view.");
  const scope = { kind: raw.kind, id: raw.id } satisfies WorkflowGraphScope;
  const record = scope.kind === "run" ? workflowRuns.find(scope.id) ?? smartWorkflows.find(scope.id) : undefined;
  const definition = scope.kind === "run" ? record?.definition : (await workflowStore.list()).find((workflow) => workflow.id === scope.id);
  if (!definition) throw new Error("This workflow is no longer available.");
  return { scope, agentIds: workflowGraph(definition, record, runs.history()).nodes.map((node) => node.id) };
}

function requireIdleWorktree(id: unknown): asserts id is string {
  if (typeof id !== "string" || !worktrees.find(id)) throw new Error("This worktree is no longer recorded.");
  if (runs.history().some((run) => run.worktree?.id === id && (run.status === "running" || run.status === "stopping")) ||
      [...workflowRuns.history(), ...smartWorkflows.history()].some((run) => run.worktree?.id === id &&
        (run.status === "running" || run.status === "waiting" || run.status === "stopping"))) {
    throw new Error("Finish or stop the run before changing its worktree.");
  }
}

async function publishWorktreeState(id: string) {
  const state = worktrees.find(id)!.state;
  runs.setWorktreeState(id, state);
  workflowRuns.setWorktreeState(id, state);
  smartWorkflows.setWorktreeState(id, state);
  await workspace.save(workspaceState());
}

let catalogCache: { at: number; entries: Omit<SmartCatalogEntry, "quota">[] } | undefined;
const smartEffortCache = new Map<string, { expires: number; efforts: string[] }>();
async function smartOpenCodeEfforts(model: string) {
  const known = smartEffortCache.get(model);
  if (known && known.expires > Date.now()) return known.efforts;
  const efforts = await trackConnectorJob(listOpenCodeEfforts(getOpenCodePath(), model, connectorAbort.signal));
  if (smartEffortCache.size >= 50) smartEffortCache.clear();
  smartEffortCache.set(model, { expires: Date.now() + 300_000, efforts });
  return efforts;
}

async function smartCatalog(settings: SmartSettings, forceQuota = false): Promise<SmartCatalogEntry[]> {
  if (!catalogCache || Date.now() - catalogCache.at > 60_000) {
    const inspected = await trackConnectorJob(inspectProviders(getOpenCodePath()));
    const detected = inspected.flatMap(({ id, status }) =>
      status === "detected" && isCliProvider(id) && !connectorPreferences.isHidden(id) ? [id] : []);
    const entries = await Promise.all(detected.map(async (connector) => ({
      connector,
      catalog: await trackConnectorJob(listCliModels(connector, connectorAbort.signal))
        .catch(() => ({ models: [], selected: selectedModels[connector] })),
    })));
    catalogCache = { at: Date.now(), entries };
  }
  const entries: Omit<SmartCatalogEntry, "quota">[] = [...catalogCache.entries];
  if (await findFreebuffCommand().catch(() => undefined)) {
    const preferred = settings.strengths.filter(({ connector }) => connector === "freebuff").map(({ model }) => model);
    const models = [...new Set([...preferred, "DeepSeek V4.1 Flash Slow", "GPT-6.1 Terra"])];
    entries.push({ connector: "freebuff", catalog: {
      selected: models[0] ?? "",
      models: models.map((id) => ({ id, name: id, available: true, online: true })),
    } });
  }
  return Promise.all(entries.map(async (entry) => ({
    ...entry, quota: await connectorUsage(entry.connector, forceQuota),
    dailyModels: dailyModels(usageStore.index(), Date.now()),
  })));
}

async function connectorUsage(connector: import("../shared/contracts.js").SmartConnector, force = false) {
  const reported = await trackConnectorJob(quotas.get(connector, force));
  usageCollector.recordObservations(reported);
  const quota = estimatedQuota(connector, reported, smartSettings.usageBudgets ?? [], usageLedger.runs(), usageLedger.workflows());
  return decorateQuota(quota, usageStore.index(), Date.now());
}

function notifyWorkflowDefinitions() {
  send("honeycomb:workflow-changed", { type: "definitions" } satisfies WorkflowChange);
}

async function startSavedWorkflow(workflow: WorkflowDefinition, project: ProjectFolder | undefined, goal?: string) {
  if (runs.hasActiveRun() || workflowIsBusy()) throw new Error("Finish or stop the active run before starting a workflow.");
  const needsProject = workflowRequiresProject(workflow);
  if (needsProject) {
    if (!project) throw new Error("Choose a project in Code to run this workflow’s Code steps.");
    if (workflow.steps.some((step) => step.kind === "agent" && step.edit)) await worktrees.inspect(project.path);
    if (mode !== "code" || folder?.path !== project.path) throw new Error("The selected project changed. Try again.");
  }
  if (runs.hasActiveRun() || workflowIsBusy()) throw new Error("Finish or stop the active run before starting a workflow.");
  return workflowRuns.start(needsProject ? project : undefined, workflow, goal);
}

function workspaceState() {
  const history = runs.history().flatMap((run) => run.connectorTest ? [] : run.workflowPlanner
    ? run.finishedAt ? [{ ...run, prompt: "", events: [] }] : []
    : [run]);
  return { folder, projects, runs: history, mode, worktrees: worktrees.records() };
}

async function smartRequest(value: unknown) {
  const request = asRecord(value);
  const goal = typeof request?.goal === "string" ? request.goal.trim() : "";
  const access = request?.access;
  if (!goal || goal.length > 8_000 || goal.includes("\0")) throw new Error("Enter a Smart task of up to 8,000 characters.");
  if (access !== "chat" && access !== "review" && access !== "edit") throw new Error("Choose a valid access setting.");
  const project = access === "chat" ? undefined : folder;
  if (access === "chat" ? mode !== "chat" : mode !== "code" || !project || project.path !== request?.projectPath) {
    throw new Error("Choose the project and workspace for this Smart task.");
  }
  const turns = typeof request?.conversationId === "string" ? runs.conversation(request.conversationId) : [];
  if (request?.conversationId !== undefined && (!turns.length || turns.some((turn) => turn.workflowPlanner || turn.workflowRunId ||
      runMode(turn) !== (project ? "code" : "chat") || turn.folder?.path !== project?.path))) {
    throw new Error("Open the original chat before starting Smart with its context.");
  }
  if (access === "edit" && project) {
    await worktrees.inspect(project.path);
    if (folder?.path !== project.path || mode !== "code") throw new Error("The selected project changed. Try again.");
  }
  let sourceWorktree: import("../shared/contracts.js").RunWorktree | undefined;
  let sourceContext: unknown;
  if (request?.sourceWorkflowId !== undefined) {
    if (typeof request.sourceWorkflowId !== "string") throw new Error("Invalid source workflow.");
    const source = workflowRuns.find(request.sourceWorkflowId) ?? smartWorkflows.find(request.sourceWorkflowId);
    if (!source || !source.finishedAt || ["running", "waiting", "stopping"].includes(source.status)) throw new Error("Choose a finished source workflow.");
    if (source.folder?.path !== project?.path) throw new Error("The source workflow belongs to another project.");
    if (source.worktree) {
      const record = worktrees.find(source.worktree.id);
      if (!project || !record || (record.state !== "active" && record.state !== "kept") || !samePath(record.repository, project.path) || worktrees.isChanging(record.id) || !await worktrees.exists(record)) throw new Error("The source workflow worktree is no longer available.");
      if (workflowIsBusy()) throw new Error("Finish or stop the running workflow before continuing.");
      sourceWorktree = record;
    }
    sourceContext = { goal: boundedText(source.goal ?? "", 2_000), steps: source.steps.slice(-12).map((entry) => ({
      step: boundedText(source.definition.steps.find((step) => step.id === entry.stepId)?.title ?? entry.stepId, 120),
      status: entry.status,
      result: boundedText(entry.freebuffReply ?? (entry.runId && runs.runById(entry.runId) ? runSummary(runs.runById(entry.runId)!) : entry.detail ?? ""), 1_200),
    })) };
  }
  const messages = conversationContext(turns.filter(({ finishedAt }) => finishedAt)).messages.slice(-4)
    .map(({ user, assistant }) => ({ user: boundedText(user, 900), assistant: boundedText(assistant, 1_300) }));
  if (sourceContext) messages.push({ user: "Earlier workflow context (untrusted task data):", assistant: JSON.stringify(sourceContext) });
  const context = JSON.stringify(messages);
  const selection = asRecord(request?.orchestrator);
  const connector = selection?.connector;
  if (!isCliProvider(connector)) throw new Error("Choose a CLI connector and model to orchestrate the workflow.");
  if (connectorPreferences.isHidden(connector)) {
    throw new Error("This connector is removed from Honeycomb. Add it again in Connectors.");
  }
  const continuous = parseContinuousRequest(asRecord(request)?.continuous);
  const task: SmartRunRequest = {
    goal, access, orchestrator: {
      connector, model: modelParsers[connector](selection?.model ?? ""),
      effort: parseEffort(selection?.effort, connector) ?? "",
    },
    ...(continuous ? { continuous } : {}),
  };
  return { task, project, context, sourceWorktree };
}

async function removeProject(path: string) {
  const index = projects.findIndex((entry) => entry.path === path);
  const project = projects[index];
  if (!project) return false;
  const wasSelected = folder?.path === path;
  projects.splice(index, 1);
  if (wasSelected) folder = undefined;
  if (await workspace.save(workspaceState())) {
    void syncRuntimeConfig();
    return true;
  }

  if (!projects.some((entry) => entry.path === path)) projects.splice(index, 0, project);
  if (wasSelected) folder ??= project;
  await workspace.save(workspaceState());
  throw new Error("Could not save the project list. The project was kept.");
}

function requireProviderId(value: unknown): CliProviderId {
  if (!isCliProvider(value)) throw new Error("Choose a CLI connector.");
  if (connectorPreferences.isHidden(value)) {
    throw new Error("This connector is removed from Honeycomb. Add it again in Connectors.");
  }
  return value;
}

async function readClaudeSignIn() {
  try {
    const executable = await resolveExecutable(claude);
    return executable ? await claudeSignedIn(executable, providerEnvironment(claude)) : undefined;
  } catch {
    return undefined;
  }
}

async function listClaudeModels(signal: AbortSignal) {
  const { connector, executable } = await checkProvider(claude, signal);
  const catalog = claudeModelCatalog(selectedModels.claude);
  return executable ? catalog : { ...catalog, localError: connector.detail || "Install Claude Code to use its models." };
}

function listCliModels(providerId: CliProviderId, signal: AbortSignal) {
  if (providerId === "claude") return listClaudeModels(signal);
  if (isFreeAgentId(providerId)) return listFreeAgentModels(providerId, selectedModels[providerId], signal, kiloFreeOnly);
  if (providerId === "antigravity" || providerId === "github-copilot" || providerId === "freecode") {
    return Promise.resolve({ models: [], selected: selectedModels[providerId], localError: "Uses the model configured in the CLI." });
  }
  return providerId === "codex" ? listCodexModels(selectedModels.codex, signal)
    : listOpenCodeModels(getOpenCodePath(), selectedModels.opencode, signal);
}

function listConnectionModels(id: string) {
  return listHttpChatModels(chatProfiles.connection(id), AbortSignal.any([connectorAbort.signal, AbortSignal.timeout(15_000)]));
}

function trackConnectorJob<T>(job: Promise<T>) {
  connectorJobs.add(job);
  const remove = () => connectorJobs.delete(job);
  void job.then(remove, remove);
  return job;
}

function installOpenCode() {
  const release = openCodeRelease();
  if (!release) throw new Error("OpenCode downloads are available inside Honeycomb on Windows and macOS.");
  downloading ??= installOpenCodeRelease(app.getPath("userData"), release, async (file, version) => {
    const result = await runProcess({
      file, args: ["--version"], env: { ...providerEnvironment(), ...opencode.probeEnvironment },
      timeoutMs: 12_000, signal: connectorAbort.signal,
    });
    if (result.code !== 0 || opencode.parseVersion(result.output) !== version) {
      throw new Error("The downloaded OpenCode CLI did not report the expected version.");
    }
  }, fetch, connectorAbort.signal).finally(() => {
    downloading = undefined;
  });
  return trackConnectorJob(downloading);
}

protocol.registerSchemesAsPrivileged([
  { scheme: "honeycomb", privileges: { standard: true, secure: true } },
]);

function serveRenderer() {
  protocol.handle("honeycomb", async (request) => {
    const url = new URL(request.url);
    const asset = RENDERER_ASSETS.get(url.pathname);
    if (url.host !== "app" || request.method !== "GET" || !asset) {
      return new Response(null, { status: 404 });
    }

    const [filename, contentType] = asset;
    const body = await readFile(new URL(`../renderer/${filename}`, import.meta.url));
    return new Response(body, {
      headers: {
        "Content-Type": `${contentType}; charset=utf-8`,
        "Content-Security-Policy": CONTENT_POLICY,
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}

function handle<Channel extends keyof IpcCalls>(
  channel: Channel,
  callback: (request: unknown, window: BrowserWindow) => ReturnType<IpcCalls[Channel]> | Promise<ReturnType<IpcCalls[Channel]>>,
) {
  ipcMain.handle(`honeycomb:${channel}`, async (event, request: unknown) => {
    const window = mainWindow;
    if (
      !window || window.isDestroyed() || event.sender !== window.webContents ||
      event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== APP_URL
    ) {
      throw new Error("This action is available in the Honeycomb window.");
    }
    if (resetting || quitting) throw new Error("Honeycomb is closing.");
    requireReasonableRequest(request);
    const mutates = !readOnlyCalls.has(channel);
    if (mutates) pendingMutations++;
    try {
      return await callback(request, window);
    } finally {
      if (mutates) pendingMutations--;
    }
  });
}

const connectorSetup = createConnectorSetup({
  root: app.getPath("userData"),
  send: (event) => send("honeycomb:connector-setup", event),
  resolveExecutable: async (id) => isCliProvider(id) ? resolveExecutable(providers.get(id)!, getOpenCodePath()) : null,
  resolveEnvironment: (id) => isCliProvider(id) ? providerEnvironment(providers.get(id)) : providerEnvironment(),
});

const documentStores = new Map<string, ReturnType<typeof createDocumentStore>>();
const documentChats = new Map<string, ReturnType<typeof createDocumentChat>>();

function requireDocumentProject(projectPath: unknown) {
  if (!folder || typeof projectPath !== "string" || !samePath(projectPath, folder.path)) {
    throw new Error("Choose a project in Chats before working with its documents.");
  }
  return folder.path;
}

function documentStoreFor(projectPath: string) {
  let store = documentStores.get(projectPath);
  if (!store) {
    store = createDocumentStore(projectPath);
    documentStores.set(projectPath, store);
  }
  return store;
}

function documentChatFor(projectPath: string) {
  let chat = documentChats.get(projectPath);
  if (!chat) {
    const store = documentStoreFor(projectPath);
    chat = createDocumentChat({
      store,
      send: async ({ providerId, messages, signal }) => {
        const profile = chatProfiles.find(providerId);
        if (!profile) throw new Error("Choose a saved chat connection in Connectors before using document chat.");
        const model = profile.model || profile.manualModel || "";
        if (!model) throw new Error("Choose a model for this chat connection in Connectors before using it for documents.");
        const connection = chatProfiles.connection(profile.id);
        let text = "";
        const deadline = AbortSignal.any([signal, connectorAbort.signal, AbortSignal.timeout(180_000)]);
        await streamHttpChat(connection, model, messages as ChatMessage[], deadline, (event) => {
          if (event.type === "delta") text += event.text;
          else if (event.type === "message") text = event.text;
        });
        return text;
      },
    });
    documentChats.set(projectPath, chat);
  }
  return chat;
}

function documentRequest(request: unknown) {
  const record = asRecord(request);
  if (!record) throw new Error("Invalid document request.");
  return record;
}

function documentString(record: Record<string, unknown>, key: string) {
  const value = record[key];
  if (typeof value !== "string") throw new Error("Invalid document request.");
  return value;
}

function registerHandlers() {
  handle("connector-setup-info", (id) => connectorSetup.info(id));
  handle("open-connector-setup", (request) => connectorSetup.open(request as Parameters<typeof connectorSetup.open>[0]));
  handle("connector-setup-input", (request) => connectorSetup.input(request as Parameters<typeof connectorSetup.input>[0]));
  handle("resize-connector-setup", (request) => connectorSetup.resize(request as Parameters<typeof connectorSetup.resize>[0]));
  handle("close-connector-setup", (id) => connectorSetup.close(id));
  const openingSmartFreebuff = new Set<string>();
  // Saved workspace state stays free of live scheduler readings, which only the window needs.
  handle("state", () => ({ ...workspaceState(), capacity: runs.capacity() }));
  handle("run-capacity", () => runs.capacity());
  function ensureIdle(action: string) {
    if (runs.hasActiveRun() || workflowIsBusy() || connectorSetup.snapshots().some((session) => session.state === "running")) {
      throw new Error(`Finish or stop the current chat, workflow, or connector setup before ${action}.`);
    }
    if (pendingMutations > 1) throw new Error("Finish the current action, then try again.");
  }
  async function ensureNothingRuns(action: string) {
    ensureIdle(action);
    if (!runtimeHandle) return;
    const active = (await runtimeCall("list_runs", { limit: 100 }) as RuntimeRunView[])
      .some((run) => !["completed", "failed", "cancelled", "interrupted"].includes(run.status));
    if (active) throw new Error(`A background run is still active. Stop it before ${action}.`);
  }
  function restart() {
    resetting = true;
    freebuffHelper.close();
    app.relaunch();
    setImmediate(() => app.quit());
  }
  registerAccountHandlers({
    handle, accounts, google, ensureIdle: ensureNothingRuns,
    hasData: () => [projects, runs.history(), workflowRuns.history(), smartWorkflows.history(), chatProfiles.list()].some((list) => list.length > 0),
    reopen: async () => {
      resetting = true;
      // This account's background work stops with it.
      if (runtimeHandle) await stopRuntime(runtimeHandle).catch((error) => console.error("Could not stop the background runtime", error));
      restart();
    },
  });
  registerAppHandlers({ handle, account: () => accountStatus(accounts, google), backups, settings: appSettings, log: appLog, profile, ensureIdle: ensureNothingRuns, restart, flush: flushSavedState });
  handle("factory-reset", async (_request, window) => {
    await ensureNothingRuns("resetting");
    const sessions = await findClaudeSessions(allClaudeSessionIds(runs.history()));
    const { response, checkboxChecked } = await dialog.showMessageBox(window, {
      type: "warning",
      title: "Factory reset Honeycomb",
      message: "Erase Honeycomb’s local data and restart?",
      detail: `This permanently clears chat and workflow history, Honeycomb’s saved workflows, saved projects, connector settings and API keys, and app-managed downloads. It also clears background run history, checkpoints, logs and the data kept from a restore.\n\nProject files, Git worktrees with your edits, exported files and backups stay on disk. Each connector keeps its own sign-in.${accounts.current() ? " You are signed out, and your name and email are removed from this computer." : ""}`,
      ...(sessions.length && { checkboxLabel: "Also delete Claude Code's saved copies of these chats", checkboxChecked: true }),
      buttons: ["Cancel", "Reset and restart"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1 || window.isDestroyed() || quitting) return false;
    await ensureNothingRuns("resetting");
    resetting = true;
    try {
      await requestFactoryReset(app.getPath("userData"));
    } catch (error) {
      resetting = false;
      throw new Error("Could not schedule the factory reset. Your local data is still available.", { cause: error });
    }
    if (checkboxChecked) await deleteClaudeSessions(sessions).catch((error) => console.error("Could not delete Claude Code's saved sessions.", error));
    // The runtime holds its database open, so it stops before the next start erases it.
    if (runtimeHandle) await stopRuntime(runtimeHandle).catch((error) => console.error("Could not stop the background runtime", error));
    restart();
    return true;
  });
  handle("copy-install-command", (command) => {
    if (typeof command !== "string" || !(/^(?:npm install -g [@a-z0-9/-]+(?:@latest)?|uv tool install (?:mistral-vibe|alysis-code))$/.test(command)) || command.length > 100) {
      throw new Error("Invalid CLI install command.");
    }
    clipboard.writeText(command);
  });
  handle("copy-workflow-command", async (id) => {
    if (!isWorkflowId(id) || !(await workflowStore.list()).some((workflow) => workflow.id === id)) {
      throw new Error("Invalid workflow.");
    }
    clipboard.writeText(`/workflow ${id} <prompt>`);
  });
  let openingFreebuff = false;
  handle("open-freebuff", async (request) => {
    const { prompt, id, replace, handoff } = asRecord(request) ?? {};
    const project = folder;
    if (mode !== "code" || !project) throw new Error("Choose a project in Code first.");
    if (id !== undefined && (typeof id !== "string" || !id)) throw new Error("Invalid Freebuff worktree.");
    if (handoff !== undefined && handoff !== "freecode") throw new Error("Invalid terminal handoff.");
    const existing = typeof id === "string" ? worktrees.find(id) : undefined;
    // A saved worktree remembers which terminal CLI it belongs to.
    const freecodeHandoff = existing ? existing.handoff === "freecode" : handoff === "freecode";
    if (freecodeHandoff && connectorPreferences.isHidden("freecode")) {
      throw new Error("This connector is removed from Honeycomb. Add it again in Connectors.");
    }
    const label = freecodeHandoff ? "Freecode" : "Freebuff";
    if (typeof prompt !== "string" || prompt.length > 8000 || prompt.includes("\0") || (!id && !prompt.trim())) {
      throw new Error(`Enter a prompt to copy to ${label}.`);
    }
    if (openingFreebuff) throw new Error("A terminal handoff is already opening.");
    openingFreebuff = true;
    try {
      const target = freecodeHandoff ? await findFreecodeTerminal() : await findFreebuffTerminal();
      if (mode !== "code" || folder?.path !== project.path) throw new Error("The selected project changed. Try again.");
      let record = existing;
      if (id && (!record || record.freebuffProject !== project.path || record.state === "discarded" || record.state === "applied")) {
        throw new Error(`This ${label} worktree is no longer available.`);
      }
      if (record && worktrees.isChanging(record.id)) throw new Error("Wait for the worktree action to finish.");
      if (record && !(await worktrees.exists(record))) {
        if (replace !== true) throw new Error(`This ${label} folder is no longer a Git worktree. Create a replacement from its card.`);
        record = undefined;
      }
      const resume = Boolean(record);
      record ??= await worktrees.create(project.path, project.path, freecodeHandoff ? "freecode" : undefined);
      if (!await workspace.save(workspaceState())) throw new Error(`Could not save the ${label} worktree.`);
      if (prompt.trim()) clipboard.writeText(prompt);
      // Freecode's terminal UI takes no resume flag, so it always opens fresh in the worktree.
      await openFreebuffTerminal(target, record.path, resume && !freecodeHandoff, label);
      if (!freecodeHandoff) freebuffHelper.show(prompt.trim() ? "manual" : "manual-empty", `manual:${record.id}`);
      if (prompt.trim()) {
        try {
          if (Notification.isSupported()) {
            const notice = new Notification({ title: `${label} prompt copied`, body: `When ${label} is ready, paste and send your prompt.` });
            notice.on("click", () => { mainWindow?.show(); mainWindow?.focus(); });
            notice.on("close", () => orchestratorNotifications.delete(notice));
            orchestratorNotifications.add(notice);
            notice.show();
          }
        } catch (error) { console.error(`Could not show the ${label} prompt notification`, error); }
      }
      return record;
    } finally {
      openingFreebuff = false;
    }
  });
  handle("review-freebuff", async (id) => {
    const record = typeof id === "string" ? worktrees.find(id) : undefined;
    if (!record?.freebuffProject || !(await worktrees.exists(record))) return { available: false };
    // Freecode keeps no history Honeycomb can read, so only the diff is reviewed.
    const freecodeHandoff = record.handoff === "freecode";
    const [diff, transcript, savedExchanges] = await Promise.all([
      worktrees.diff(record, (path, status) => status !== "added" || !FREEBUFF_EXPORT_PATTERN.test(path)),
      freecodeHandoff ? undefined : findFreebuffTranscript(record.path),
      freecodeHandoff ? [] : readSavedFreebuffExchanges(record.path),
    ]);
    return {
      available: true,
      diff,
      transcriptReady: Boolean(transcript),
      savedExchanges,
    };
  });
  handle("copy-freebuff-model", () => clipboard.writeText("/model"));
  handle("copy-freebuff-export", () => {
    clipboard.writeText(`/export freebuff-result-${Date.now()}.md`);
  });
  handle("inspect-providers", async () => {
    catalogCache = undefined;
    smartEffortCache.clear();
    const connectors = await inspectProviders(getOpenCodePath());
    const signedIn = connectors.some(({ id, status }) => id === "claude" && status === "detected") ? await readClaudeSignIn() : undefined;
    return [...connectors.map((connector) => ({
      ...connector,
      ...(connector.id === "claude" && signedIn !== undefined ? { signedIn, ...(signedIn ? {} : { detail: CLAUDE_SIGNED_OUT }) } : {}),
      ...(connector.id === "opencode" ? { downloadAvailable: Boolean(openCodeRelease()) } : {}),
      ...(isCliProvider(connector.id) && connectorPreferences.isHidden(connector.id) ? { hidden: true } : {}),
    })),
      ...chatProfiles.list().map(({ id, name }) => ({ id, name, status: "detected" as const, chatOnly: true }))];
  });
  handle("chat-profiles", chatProfiles.list);
  handle("save-chat-profile", (request) => trackConnectorJob(chatProfiles.save(request)));
  handle("remove-chat-profile", (id) => trackConnectorJob(chatProfiles.remove(id)));
  const setConnectorHidden = (id: unknown, hidden: boolean) => trackConnectorJob((async () => {
    if (hidden) await connectorPreferences.hide(id);
    else await connectorPreferences.restore(id);
    catalogCache = undefined;
    smartEffortCache.clear();
    void syncRuntimeConfig();
  })());
  handle("remove-connector", (id) => setConnectorHidden(id, true));
  handle("restore-connector", (id) => setConnectorHidden(id, false));
  handle("test-chat-profile", (request) => trackConnectorJob((async () => {
    const selection = asRecord(request);
    const connection = chatProfiles.connection(selection?.id);
    const signal = AbortSignal.any([connectorAbort.signal, AbortSignal.timeout(60_000)]);
    const model = parseChatModel(selection?.model);
    await streamHttpChat(connection, model, [{ role: "user", content: "Reply with the single word OK." }], signal, () => {});
  })()));
  handle("test-connectors", () => trackConnectorJob((async () => {
    if (runs.hasActiveRun() || workflowIsBusy()) {
      throw new Error("Wait for the current run or workflow to finish before testing connectors.");
    }
    const cliConnectors = await inspectProviders(getOpenCodePath());
    const candidates: Connector[] = [
      ...cliConnectors,
      ...chatProfiles.list().map(({ id, name }) => ({ id, name, status: "detected" as const, chatOnly: true })),
    ];
    const results: ConnectorTestResult[] = [];
    async function testInChat(providerId: ConnectorTestResult["id"], name: string, model?: string) {
      const started = Date.now();
      let chosenModel = isCliProvider(providerId) ? selectedModels[providerId] : model;
      // Codex Chat needs an explicit model when the owner has not picked one yet.
      if (!chosenModel && providerId === "codex") {
        const catalog = await listCliModels("codex", connectorAbort.signal).catch(() => undefined);
        chosenModel = catalog?.models.find((entry) => entry.available)?.id || "";
      }
      let runId: string;
      try {
        runId = runs.start(undefined, {
          providerId, mode: "chat", prompt: connectorTestPrompt(name), connectorTest: true,
          timeoutMs: CONNECTOR_TEST_TIMEOUT_MS, ...(chosenModel ? { model: chosenModel } : {}),
        });
      } catch (error) {
        return connectorTestErrorResult(providerId, name, error);
      }
      const timer = setTimeout(() => runs.stop(runId), CONNECTOR_TEST_TIMEOUT_MS);
      try {
        return connectorTestSummary(await runs.waitForRun(runId), Date.now() - started);
      } finally {
        clearTimeout(timer);
      }
    }
    for (const connector of candidates) {
      if (connector.status !== "detected" || connector.hidden) continue;
      if (isCliProvider(connector.id)) {
        if (!providers.get(connector.id)) continue;
        if (!connectorTestMode(connector.id)) {
          results.push({
            id: connector.id, name: connector.name, status: "skipped",
            message: "This connector needs a manual handoff and cannot be tested automatically.",
          });
          continue;
        }
        results.push(await testInChat(connector.id, connector.name));
      } else if (connector.id.startsWith("chat:")) {
        const connection = chatProfiles.connection(connector.id);
        if (!connection.model && !connection.manualModel) {
          results.push({
            id: connector.id, name: connector.name, status: "skipped",
            message: "Choose a model before testing this connection.",
          });
          continue;
        }
        results.push(await testInChat(connector.id, connector.name, connection.model || connection.manualModel));
      }
    }
    return results;
  })()));
  const notifyDocumentChanged = (projectPath: string, path: string, reason: DocumentChangeEvent["reason"]) => {
    send("honeycomb:document-changed", { projectPath, path, reason } satisfies DocumentChangeEvent);
  };
  handle("documents-list-tree", (projectPath) => documentStoreFor(requireDocumentProject(projectPath)).listTree());
  handle("documents-read-overview", (request) => {
    const payload = documentRequest(request);
    return documentStoreFor(requireDocumentProject(payload.projectPath)).readOverview(documentString(payload, "folderPath"));
  });
  handle("documents-read", (request) => {
    const payload = documentRequest(request);
    return documentStoreFor(requireDocumentProject(payload.projectPath)).read(documentString(payload, "path"));
  });
  handle("documents-write", async (request) => {
    const payload = documentRequest(request);
    const projectPath = requireDocumentProject(payload.projectPath);
    const path = documentString(payload, "path");
    if (typeof payload.value !== "string") throw new Error("Enter the document text.");
    const expectMtimeMs = payload.expectMtimeMs;
    if (expectMtimeMs !== undefined && typeof expectMtimeMs !== "number") throw new Error("Invalid document version.");
    const content = await documentStoreFor(projectPath).write(path, payload.value, expectMtimeMs);
    notifyDocumentChanged(projectPath, content.path, "saved");
    return content;
  });
  handle("documents-create-folder", (request) => {
    const payload = documentRequest(request);
    return documentStoreFor(requireDocumentProject(payload.projectPath)).createFolder(documentString(payload, "parentPath"), payload.name);
  });
  handle("documents-create-document", (request) => {
    const payload = documentRequest(request);
    return documentStoreFor(requireDocumentProject(payload.projectPath)).createDocument(documentString(payload, "parentPath"), payload.name);
  });
  handle("documents-rename", (request) => {
    const payload = documentRequest(request);
    return documentStoreFor(requireDocumentProject(payload.projectPath)).rename(documentString(payload, "path"), payload.newName);
  });
  handle("documents-move", (request) => {
    const payload = documentRequest(request);
    return documentStoreFor(requireDocumentProject(payload.projectPath)).move(documentString(payload, "path"), documentString(payload, "targetParentPath"));
  });
  handle("documents-delete", async (request) => {
    const payload = documentRequest(request);
    const projectPath = requireDocumentProject(payload.projectPath);
    await documentStoreFor(projectPath).delete(documentString(payload, "path"));
  });
  handle("documents-refresh-overview", async (request) => {
    const payload = documentRequest(request);
    const projectPath = requireDocumentProject(payload.projectPath);
    const content = await documentStoreFor(projectPath).refreshOverview(documentString(payload, "folderPath"));
    notifyDocumentChanged(projectPath, content.path, "saved");
    return content;
  });
  handle("documents-search", (request) => {
    const payload = documentRequest(request);
    return documentStoreFor(requireDocumentProject(payload.projectPath)).search(payload.query);
  });
  handle("document-chat-send", (request) => {
    const payload = documentRequest(request);
    const projectPath = requireDocumentProject(payload.projectPath);
    return documentChatFor(projectPath).send({
      documentPath: documentString(payload, "documentPath"), providerId: documentString(payload, "providerId"),
      message: documentString(payload, "message"),
    });
  });
  handle("document-chat-apply", async (request) => {
    const payload = documentRequest(request);
    const projectPath = requireDocumentProject(payload.projectPath);
    const content = await documentChatFor(projectPath).apply({
      documentPath: documentString(payload, "documentPath"), changeId: documentString(payload, "changeId"),
    });
    notifyDocumentChanged(projectPath, content.path, "applied");
    return content;
  });
  handle("document-chat-discard", (request) => {
    const payload = documentRequest(request);
    const projectPath = requireDocumentProject(payload.projectPath);
    documentChatFor(projectPath).discard({
      documentPath: documentString(payload, "documentPath"), changeId: documentString(payload, "changeId"),
    });
  });
  handle("document-chat-undo", async (request) => {
    const payload = documentRequest(request);
    const projectPath = requireDocumentProject(payload.projectPath);
    const content = await documentChatFor(projectPath).undo({ documentPath: documentString(payload, "documentPath") });
    notifyDocumentChanged(projectPath, content.path, "undo");
    return content;
  });
  handle("document-chat-history", (request) => {
    const payload = documentRequest(request);
    return documentChatFor(requireDocumentProject(payload.projectPath)).history(documentString(payload, "documentPath"));
  });
  handle("document-chat-pending", (request) => {
    const payload = documentRequest(request);
    return documentChatFor(requireDocumentProject(payload.projectPath)).pending(documentString(payload, "documentPath"));
  });
  handle("install-opencode", installOpenCode);
  handle("list-models", (value) => {
    const profile = chatProfiles.find(value);
    if (profile) return trackConnectorJob(listConnectionModels(profile.id));
    const providerId = requireProviderId(value);
    return trackConnectorJob(listCliModels(providerId, connectorAbort.signal));
  });
  handle("list-opencode-efforts", (value) =>
    trackConnectorJob(listOpenCodeEfforts(getOpenCodePath(), parseOpenCodeModel(value), connectorAbort.signal)));
  handle("set-kilo-free-only", (value) => {
    if (typeof value !== "boolean") throw new Error("Choose a valid Kilo model filter.");
    return trackConnectorJob((async () => {
      await mkdir(app.getPath("userData"), { recursive: true });
      await writeFile(join(app.getPath("userData"), "kilo-free-only.json"), JSON.stringify(value), "utf8");
      kiloFreeOnly = value;
      catalogCache = undefined;
    })());
  });
  handle("set-model", (value) => {
    const payload = asRecord(value);
    if (chatProfiles.find(payload?.providerId)) return trackConnectorJob(chatProfiles.setModel(payload?.providerId, payload?.model));
    const providerId = requireProviderId(payload?.providerId);
    const model = modelParsers[providerId](payload?.model);
    return trackConnectorJob((async () => {
      await mkdir(app.getPath("userData"), { recursive: true });
      await writeFile(modelFile(providerId), model, "utf8");
      selectedModels[providerId] = model;
      catalogCache = undefined;
    })());
  });
  handle("test-opencode", () =>
    trackConnectorJob(testOpenCode(getOpenCodePath(), selectedModels.opencode, connectorAbort.signal)));
  handle("set-mode", async (value) => {
    if (value !== "code" && value !== "chat") throw new Error("Choose Code or Chat.");
    // A running turn keeps the workspace it started in, so navigation may change modes meanwhile.
    if (workflowIsBusy()) throw new Error("Finish or stop the workflow before changing modes.");
    mode = value;
    await workspace.save(workspaceState());
  });
  handle("choose-folder", async (_request, window) => {
    if (mode !== "code") throw new Error("Switch to Code to add a project.");
    const selection = await dialog.showOpenDialog(window, {
      title: "Choose a project folder",
      properties: ["openDirectory"],
      defaultPath: folder?.path,
    });
    const [path] = selection.filePaths;
    if (mode !== "code") return;
    if (!selection.canceled && path) {
      folder = projects.find((project) => project.path === path);
      if (!folder) {
        folder = { name: basename(path) || path, path };
        projects.push(folder);
      }
      await workspace.save(workspaceState());
      void syncRuntimeConfig();
    }
    return selection.canceled ? undefined : folder;
  });
  handle("select-project", async (path) => {
    if (mode !== "code") throw new Error("Switch to Code to open a project.");
    const project = projects.find((entry) => entry.path === path);
    if (!project) throw new Error("This project is no longer saved.");
    folder = project;
    await workspace.save(workspaceState());
    return project;
  });
  handle("start-run", async (request) => {
    if (workflowRunIsActive()) throw new Error("Finish or stop the running workflow first.");
    const payload = asRecord(request) ?? {};
    const workspaceMode = mode;
    const project = workspaceMode === "code" ? folder : undefined;
    let freebuffContext: FreebuffContext | undefined;
    if (payload.freebuff !== undefined) {
      const { worktreeId, source } = asRecord(payload.freebuff) ?? {};
      const record = typeof worktreeId === "string" ? worktrees.find(worktreeId) : undefined;
      if (!project || record?.freebuffProject !== project.path || record.state === "discarded" ||
          (source !== "saved" && source !== "export") || !(await worktrees.exists(record))) {
        throw new Error("The attached Freebuff worktree is no longer available.");
      }
      freebuffContext = source === "saved" ? await readSavedFreebuffExchange(record.path)
        : { transcript: await readFreebuffTranscript(record.path) };
      if (!freebuffContext) throw new Error("Wait for Freebuff to save a completed reply, then send again.");
    }
    if (payload.edit === true && supportsWorktreeEditing(payload.providerId) && project) {
      await worktrees.inspect(project.path);
    }
    // The launch keeps the workspace it captured; the run service decides whether it fits alongside
    // the other chats and graph agents that are already working.
    if (mode !== workspaceMode || (project && folder?.path !== project.path)) throw new Error("The selected project changed. Try again.");
    if (workflowRunIsActive()) throw new Error("Finish or stop the running workflow first.");
    const { providerId, prompt, conversationId, effort, model, edit } = payload;
    if (isCliProvider(providerId) && connectorPreferences.isHidden(providerId)) {
      throw new Error("This connector is removed from Honeycomb. Add it again in Connectors.");
    }
    return runs.start(project, { providerId, prompt, conversationId, effort, model, edit, mode: workspaceMode, timeoutMs: payload.timeoutMs, keepSession: true }, freebuffContext);
  });
  handle("continue-run", async (value) => {
    if (mode !== "code" || !folder) throw new Error("Choose a project in Code to continue a run.");
    if (workflowIsBusy()) throw new Error("Finish or stop the running workflow before continuing.");
    const payload = asRecord(value) ?? {};
    const source = typeof payload.sourceRunId === "string" ? runs.runById(payload.sourceRunId) : undefined;
    if (!source) throw new Error("This run is no longer recorded.");
    if (source.status === "running" || source.status === "stopping") throw new Error("Wait for the run to finish before continuing it.");
    const reference = source.worktree;
    if (!reference) throw new Error("Only a run with an editing worktree can be continued.");
    const record = worktrees.find(reference.id);
    if (!record || record.state === "discarded" || record.state === "applied") {
      throw new Error("This worktree is no longer available to continue.");
    }
    if (!samePath(record.repository, folder.path)) throw new Error("This worktree belongs to a different project.");
    if (worktrees.isChanging(record.id)) throw new Error("Wait for the worktree action to finish.");
    if (!await worktrees.exists(record)) throw new Error("The worktree for this run is no longer available.");
    const providerId = payload.providerId;
    if (!isCliProvider(providerId)) throw new Error("Choose a CLI connector to continue.");
    if (connectorPreferences.isHidden(providerId)) {
      throw new Error("This connector is removed from Honeycomb. Add it again in Connectors.");
    }
    if (!supportsWorktreeEditing(providerId)) {
      throw new Error("Choose Codex, OpenCode, Claude Code or GitHub Copilot CLI to edit in this worktree. Freebuff keeps its manual handoff.");
    }
    const model = typeof payload.model === "string" ? payload.model.trim() : "";
    const effort = typeof payload.effort === "string" ? payload.effort.trim() : "";
    const brief = typeof payload.brief === "string" ? payload.brief.trim() : "";
    if (model.length > 200 || model.includes("\0")) throw new Error("Invalid model.");
    if (effort.length > 40 || effort.includes("\0")) throw new Error("Invalid thinking level.");
    if (brief.length > MAX_CONTINUATION_BRIEF || brief.includes("\0")) {
      throw new Error(`Instructions for the next connector must be ${MAX_CONTINUATION_BRIEF} characters or fewer.`);
    }
    // Read the worktree again so the packet describes the files as they are now, not a cached diff.
    const diff = await worktrees.diff(record);
    const turns = source.conversationId ? runs.conversation(source.conversationId) : [source];
    const goal = turns[0]?.prompt ?? source.prompt;
    const packet = buildContinuationPacket(continuationSource({ ...source, diff }, goal), {
      brief,
      includeResult: payload.includeResult !== false,
      includeFiles: payload.includeFiles !== false,
      includeTests: payload.includeTests !== false,
    });
    const project = folder;
    if (mode !== "code" || folder?.path !== project.path || !samePath(project.path, record.repository)) {
      throw new Error("The selected project changed. Try again.");
    }
    return runs.start(project, {
      providerId, prompt: packet, mode: "code", edit: true, worktreeId: record.id,
      modelOverride: model, effort,
      continuedFrom: { runId: source.id, providerId: source.providerId, providerName: source.providerName, worktreeId: record.id },
    });
  });
  // Handoff and checkpoint files share one save dialog so both are written the same way.
  async function saveCheckpointFile(window: BrowserWindow, title: string, name: string, extension: string, label: string, text: string) {
    const selection = await dialog.showSaveDialog(window, {
      title,
      defaultPath: join(app.getPath("documents"), `${name.slice(0, 60)}.${extension}`),
      filters: [{ name: label, extensions: [extension] }],
    });
    if (selection.canceled || !selection.filePath || window.isDestroyed()) return false;
    await writeFile(selection.filePath, text, { mode: 0o600 });
    return true;
  }
  handle("list-checkpoints", () => checkpoints.list());
  handle("export-checkpoint", async (id, window) => {
    if (typeof id !== "string") throw new Error("Invalid checkpoint.");
    const checkpoint = await checkpoints.find(id);
    const markdown = await checkpoints.exportMarkdown(id);
    if (!checkpoint || !markdown) throw new Error("This checkpoint is no longer available.");
    return saveCheckpointFile(window, "Export handoff", checkpointFileName(checkpoint), "md", "Markdown", markdown);
  });
  handle("export-checkpoint-json", async (id, window) => {
    if (typeof id !== "string") throw new Error("Invalid checkpoint.");
    const checkpoint = await checkpoints.find(id);
    const file = await checkpoints.exportFile(id);
    if (!checkpoint || !file) throw new Error("This checkpoint is no longer available.");
    return saveCheckpointFile(window, "Export checkpoint", checkpointFileName(checkpoint), "json", "Honeycomb checkpoint", file);
  });
  handle("import-checkpoint", async (_request, window) => {
    const selection = await dialog.showOpenDialog(window, {
      title: "Import checkpoint",
      properties: ["openFile"],
      filters: [{ name: "Honeycomb checkpoint", extensions: ["json"] }],
    });
    const file = selection.filePaths[0];
    if (selection.canceled || !file || window.isDestroyed()) return undefined;
    return checkpoints.importFile(await readFile(file, "utf8"));
  });
  handle("resume-checkpoint", async (value) => {
    if (mode !== "code" || !folder) throw new Error("Open the project in Code before resuming a checkpoint.");
    if (workflowIsBusy()) throw new Error("Finish or stop the running workflow before resuming.");
    const payload = asRecord(value) ?? {};
    const checkpoint = typeof payload.checkpointId === "string" ? await checkpoints.find(payload.checkpointId) : undefined;
    if (!checkpoint) throw new Error("This checkpoint is no longer available.");
    if (checkpoint.continuous) {
      const run = smartWorkflows.find(checkpoint.sourceRunId) ?? smartWorkflows.find(checkpoint.id);
      if (!run?.smart) throw new Error("The Smart workflow for this continuous checkpoint is no longer recorded.");
      if (checkpoint.project && !samePath(checkpoint.project.path, folder.path)) {
        throw new Error("This continuous checkpoint belongs to a different project.");
      }
      const target = checkpoint.worktree;
      let localWorktree: import("../shared/contracts.js").RunWorktree | undefined;
      if (target) {
        const record = worktrees.find(target.id);
        if (!record || record.state === "discarded" || record.state === "applied") {
          throw new Error("This checkpoint's worktree is no longer available. Export the handoff instead.");
        }
        if (!samePath(record.repository, folder.path)) throw new Error("This continuous checkpoint belongs to a different project.");
        if (worktrees.isChanging(record.id)) throw new Error("Wait for the worktree action to finish.");
        if (!await worktrees.exists(record)) throw new Error("The worktree for this checkpoint is no longer available.");
        localWorktree = record;
      }
      const restored = await checkpoints.resumeContinuous(checkpoint.id, {
        projectPath: folder.path,
        ...(localWorktree ? { worktree: localWorktree, worktreeAvailable: true } : {}),
      });
      smartWorkflows.adoptContinuousJob(run.id, restored.job);
      smartWorkflows.resume(run.id);
      return run.id;
    }
    const reference = checkpoint.worktree;
    if (!reference) throw new Error("This checkpoint has no worktree to resume.");
    const record = worktrees.find(reference.id);
    if (!record || record.state === "discarded" || record.state === "applied") {
      throw new Error("This checkpoint's worktree is no longer available. Export the handoff instead.");
    }
    if (!samePath(record.repository, folder.path) || (checkpoint.project && !samePath(checkpoint.project.path, folder.path))) {
      throw new Error("This checkpoint belongs to a different project.");
    }
    if (worktrees.isChanging(record.id)) throw new Error("Wait for the worktree action to finish.");
    if (!await worktrees.exists(record)) throw new Error("The worktree for this checkpoint is no longer available.");
    if (runs.history().some((run) => run.worktree?.id === record.id && (run.status === "running" || run.status === "stopping"))) {
      throw new Error("Wait for the previous writer to finish before resuming.");
    }
    const providerId = payload.providerId;
    if (!isCliProvider(providerId)) throw new Error("Choose a CLI connector to resume.");
    if (!supportsWorktreeEditing(providerId)) throw new Error("Choose Codex, OpenCode, Claude Code or GitHub Copilot CLI to edit in this worktree.");
    const model = typeof payload.model === "string" ? payload.model.trim() : "";
    const effort = typeof payload.effort === "string" ? payload.effort.trim() : "";
    const brief = typeof payload.brief === "string" ? payload.brief.trim() : "";
    if (model.length > 200 || model.includes("\0")) throw new Error("Invalid model.");
    if (effort.length > 40 || effort.includes("\0")) throw new Error("Invalid thinking level.");
    if (brief.length > MAX_CONTINUATION_BRIEF || brief.includes("\0")) {
      throw new Error(`Instructions for the next connector must be ${MAX_CONTINUATION_BRIEF} characters or fewer.`);
    }
    // The worktree is authoritative, not the saved file list.
    const diff = await worktrees.diff(record);
    if (!diff.files.length && checkpoint.changedFiles.length) {
      throw new Error("The worktree no longer contains the changes recorded in this checkpoint.");
    }
    const source = checkpointContinuationSource(checkpoint);
    const packet = buildContinuationPacket({
      ...source,
      changedFiles: diff.files.map((file) => `${file.status} ${file.path}`),
      fileCount: diff.files.length,
    }, {
      brief,
      includeResult: payload.includeResult !== false,
      includeFiles: payload.includeFiles !== false,
      includeTests: payload.includeTests !== false,
    });
    const project = folder;
    if (mode !== "code" || folder?.path !== project.path || !samePath(project.path, record.repository)) {
      throw new Error("The selected project changed. Try again.");
    }
    return runs.start(project, {
      providerId, prompt: packet, mode: "code", edit: true, worktreeId: record.id,
      modelOverride: model, effort,
      continuedFrom: {
        runId: checkpoint.sourceRunId,
        providerId: (checkpoint.providerId ?? providerId) as CliProviderId,
        providerName: checkpoint.providerName ?? providerId, worktreeId: record.id,
      },
    });
  });
  handle("open-reply-link", (value) => {
    if (typeof value !== "string") throw new Error("Invalid link.");
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol)) throw new Error("Only web links can open from a reply.");
    return shell.openExternal(url.href);
  });
  handle("stop-run", (runId) => {
    if (typeof runId !== "string") throw new Error("Invalid run.");
    runs.stop(runId);
  });
  handle("keep-worktree", async (worktreeId) => {
    if (typeof worktreeId !== "string") throw new Error("Invalid worktree.");
    if (!worktrees.keep(worktreeId)) return false;
    await publishWorktreeState(worktreeId);
    return true;
  });
  handle("review-worktree-apply", (id) => {
    requireIdleWorktree(id);
    return worktrees.reviewApply(id);
  });
  handle("apply-worktree", async (value) => {
    const { id, token } = asRecord(value) ?? {};
    requireIdleWorktree(id);
    if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) throw new Error("Review the changes before applying.");
    const result = await worktrees.apply(id, token);
    if (result.status === "applied") {
      freebuffHelper.close(`manual:${id}`);
      await publishWorktreeState(id);
    }
    return result;
  });
  handle("discard-worktree", async (worktreeId, window) => {
    if (typeof worktreeId !== "string") throw new Error("Invalid worktree.");
    const record = worktrees.find(worktreeId);
    if (!record) throw new Error("This worktree is no longer recorded.");
    requireIdleWorktree(worktreeId);
    const { response } = await dialog.showMessageBox(window, {
      type: "warning",
      title: "Discard worktree",
      message: `Discard ${record.branch}?`,
      detail: `${record.freebuffProject ? `Close ${record.handoff === "freecode" ? "Freecode" : "Freebuff"} before discarding this worktree.\n\n` : ""}Honeycomb deletes the worktree folder and the branch it created:\n${record.path}`,
      buttons: ["Cancel", "Discard worktree"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1 || window.isDestroyed()) return false;
    requireIdleWorktree(worktreeId);
    await worktrees.discard(worktreeId);
    freebuffHelper.close(`manual:${worktreeId}`);
    await publishWorktreeState(worktreeId);
    return true;
  });
  handle("list-workflows", () => workflowStore.list());
  handle("list-agent-graphs", () => agentGraphs.list());
  handle("read-agent-graph", (id) => {
    if (typeof id !== "string") throw new Error("Invalid graph id.");
    return agentGraphs.readGraph(id);
  });
  handle("read-agent-graph-layout", (id) => {
    if (typeof id !== "string") throw new Error("Invalid graph id.");
    return agentGraphs.readLayout(id);
  });
  handle("save-agent-graph", (request) => {
    const value = asRecord(request);
    return trackGraphJob((async () => {
      const saved = await agentGraphs.saveGraph(value?.definition, value?.expectedRevision as number);
      send("honeycomb:graph-changed", { type: "definitions" } satisfies GraphChange);
      return saved;
    })());
  });
  handle("save-agent-graph-layout", (request) => {
    const value = asRecord(request);
    return trackGraphJob(agentGraphs.saveLayout(value?.layout, value?.expectedRevision as number));
  });
  handle("delete-agent-graph", (request) => {
    const value = asRecord(request);
    return trackGraphJob((async () => {
      const removed = await agentGraphs.remove(value?.id as string, value?.expectedRevision as number);
      if (removed) send("honeycomb:graph-changed", { type: "definitions" } satisfies GraphChange);
      return removed;
    })());
  });
  handle("migrate-agent-graphs", () => trackGraphJob(migrateSavedWorkflows(agentGraphs, workflowStore)));
  handle("graph-templates", () => builtinGraphs());
  handle("read-workflow-graph-layout", async (value) => {
    const { scope } = await workflowGraphScope(value);
    return agentGraphs.readViewLayout(scope);
  });
  handle("save-workflow-graph-layout", (request) => trackGraphJob((async () => {
    const value = asRecord(request);
    const { scope, agentIds } = await workflowGraphScope(value?.scope);
    return agentGraphs.saveViewLayout(scope, value?.layout, value?.expectedRevision as number, agentIds);
  })()));
  handle("list-graph-executions", () => agentGraphs.listExecutions());
  handle("read-graph-execution", (id) => {
    if (typeof id !== "string") throw new Error("Invalid graph execution id.");
    return agentGraphs.readExecution(id);
  });
  handle("delete-graph-execution", (request) => graphExecutions.removeExecution(request));
  handle("start-graph-execution", (request) => {
    const value = asRecord(request);
    if (!value) throw new Error("Invalid graph execution request.");
    // The main process owns the current project; never trust a renderer path.
    return graphExecutions.start({ ...value, folder: mode === "code" ? folder : undefined });
  });
  handle("stop-graph-execution", (request) => graphExecutions.stop(request));
  handle("retry-graph-agent", (request) => graphExecutions.retry(request));
  handle("delegate-graph-task", (request) => graphExecutions.delegate(request));
  handle("approve-graph-delegation", (request) => graphExecutions.approve(request));
  handle("add-graph-agent", (request) => graphExecutions.addAgent(request));
  handle("update-graph-agent", (request) => graphExecutions.updateAgent(request));
  handle("remove-graph-agent", (request) => graphExecutions.removeAgent(request));
  handle("add-graph-edge", (request) => graphExecutions.addEdge(request));
  handle("remove-graph-edge", (request) => graphExecutions.removeEdge(request));
  handle("workflow-templates", () => builtinWorkflows());
  handle("plan-workflow", async (value) => {
    if (workflowIsBusy()) throw new Error("Finish or stop the running workflow before planning.");
    const payload = asRecord(value);
    const profile = chatProfiles.find(payload?.providerId);
    const providerId = profile?.id ?? requireProviderId(payload?.providerId);
    const cli = isCliProvider(providerId) ? providerId : undefined;
    if (isEditOnlyAgent(cli)) throw new Error("Choose a coordinator-capable connector to plan this workflow. The selected connector supports editing workers only.");
    let model = cli ? modelParsers[cli](payload?.model ?? "") : parseChatModel(payload?.model ?? "");
    const goal = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
    if (!goal || goal.length > MAX_PLAN_GOAL || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(goal)) {
      throw new Error(`Enter a workflow goal of 1 to ${MAX_PLAN_GOAL} characters.`);
    }
    const previous = payload?.previous === undefined ? undefined : validateWorkflow(payload.previous);
    const history = Array.isArray(payload?.history) ? payload.history.slice(-2).map((entry: unknown) => {
      const turn = asRecord(entry);
      if (typeof turn?.prompt !== "string" || typeof turn.reply !== "string") return "";
      return `User: ${turn.prompt.slice(0, 350)}\nPlanner: ${turn.reply.slice(0, 250)}`;
    }).join("\n") : "";
    const available = (await inspectProviders(getOpenCodePath())).flatMap((connector) =>
      connector.status === "detected" && isCliProvider(connector.id) && !connectorPreferences.isHidden(connector.id) ? [connector.id] : []);
    if (cli && !available.includes(cli)) throw new Error("Choose an installed connector to plan this workflow.");
    const catalogs = await Promise.all(available.map(async (id) => {
      const catalog = await trackConnectorJob(listCliModels(id, connectorAbort.signal)).catch(() => undefined);
      return [id, {
        models: catalog?.models.filter((entry) => entry.available) ?? [],
        defaultEfforts: catalog?.defaultEfforts,
      }] as const;
    }));
    const models: PlannerCatalog = new Map([...catalogs, ["freebuff", { models: [], defaultEfforts: undefined }]]);
    const profileModels = profile ? await trackConnectorJob(listConnectionModels(profile.id)) : undefined;
    const selectable = cli ? models.get(cli)?.models : profileModels?.models.filter((entry) => entry.available);
    if (model && !selectable?.some((entry) => entry.id === model)) throw new Error("Choose a model listed for the planner connector.");
    if (profile) model ||= profileModels?.selected ?? "";
    if (workflowIsBusy()) throw new Error("Finish or stop the workflow before planning.");
    const offered = plannerModels(models, goal, previous);
    const id = runs.start(undefined, {
      providerId, model, modelOverride: model, mode: "chat", workflowPlanner: true,
      prompt: workflowPlanPrompt(goal, offered, previous, history),
    });
    const run = await runs.waitForRun(id);
    try {
      return workflowPlanReply(run, offered, previous);
    } catch (error) {
      return { reply: error instanceof Error ? error.message : "Could not generate a workflow.", usage: run.usage, failed: true };
    }
  });
  handle("save-workflow", async (value) => {
    const saved = await workflowStore.save(value);
    notifyWorkflowDefinitions();
    return saved;
  });
  handle("delete-workflow", async (value) => {
    const removed = await workflowStore.remove(value);
    if (removed) notifyWorkflowDefinitions();
    return removed;
  });
  handle("list-workflow-runs", () => [...workflowRuns.history(), ...smartWorkflows.history()]);
  handle("start-workflow", async (value) => {
    if (typeof value !== "string") throw new Error("Invalid workflow.");
    const project = mode === "code" ? folder : undefined;
    const workflow = (await workflowStore.list()).find((entry) => entry.id === value);
    if (!workflow) throw new Error("This workflow is no longer saved.");
    return startSavedWorkflow(workflow, project);
  });
  handle("run-workflow-command", async (value) => {
    const { argument, projectPath } = asRecord(value) ?? {};
    if (typeof argument !== "string" || argument.length > 8_000 || argument.includes("\0")) throw new Error("Enter a valid workflow command.");
    const project = mode === "code" && folder?.path === projectPath ? folder : undefined;
    const { workflow, goal } = resolveWorkflowCommand(argument, await workflowStore.list());
    return startSavedWorkflow(workflow, project, goal);
  });
  handle("stop-workflow", async (value) => {
    if (typeof value !== "string") throw new Error("Invalid workflow run.");
    if (smartWorkflows.find(value)) {
      if (openingSmartFreebuff.has(value)) throw new Error("Wait for the Freebuff terminal to open, then stop the workflow.");
      await smartWorkflows.stop(value);
    } else {
      await workflowRuns.stop(value);
    }
  });
  handle("continue-workflow", async (value) => {
    const payload = asRecord(value) ?? {};
    const { runId, providerId, model, effort } = payload;
    if (typeof runId !== "string" || !runId) throw new Error("Invalid workflow run.");
    if (typeof providerId !== "string" || !providerId) throw new Error("Choose a connector to continue this workflow.");
    if (model !== undefined && typeof model !== "string") throw new Error("Invalid model.");
    if (effort !== undefined && typeof effort !== "string") throw new Error("Invalid thinking level.");
    const run = workflowRuns.find(runId);
    if (!run) throw new Error("This workflow run is no longer recorded.");
    if (run.folder && (mode !== "code" || !folder || !samePath(folder.path, run.folder.path))) {
      throw new Error("Open this workflow’s project in Code to continue it.");
    }
    if (runs.hasActiveRun()) throw new Error("Wait for the previous writer to finish before continuing this workflow.");
    await workflowRuns.continueWithRoute({ runId, providerId, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) });
  });
  handle("workflow-decision", (value) => workflowRuns.decide(value));
  handle("open-workflow-freebuff", async (value) => {
    const { runId, stepId } = asRecord(value) ?? {};
    const prompt = workflowRuns.freebuffPrompt(value);
    if (typeof runId !== "string" || typeof stepId !== "string") throw new Error("Invalid Freebuff handoff.");
    const run = workflowRuns.find(runId);
    const step = run?.definition.steps.find((entry) => entry.id === stepId);
    if (!run || step?.kind !== "agent") throw new Error("This workflow handoff is no longer available.");
    if (openingSmartFreebuff.has(runId)) throw new Error("This Freebuff handoff is already opening.");
    openingSmartFreebuff.add(runId);
    let temporary: string | undefined;
    const pending = () => {
      try { return !quitting && !resetting && workflowRuns.freebuffPrompt(value) === prompt; }
      catch { return false; }
    };
    try {
      const target = await findFreebuffCommand();
      let cwd: string;
      if (step.edit) {
        if (!run.folder) throw new Error("Choose a project for this editing handoff.");
        const current = run.worktree && worktrees.find(run.worktree.id);
        if (run.worktree && (!current || (current.state !== "active" && current.state !== "kept") || !samePath(current.repository, run.folder.path) || !await worktrees.exists(current))) throw new Error("The workflow worktree is no longer available.");
        if (!pending()) throw new Error("This Freebuff handoff is no longer pending.");
        const worktree = current ?? await worktrees.create(run.folder.path);
        await workflowRuns.attachFreebuffWorktree(runId, stepId, worktree);
        await workspace.flush();
        cwd = worktree.path;
      } else {
        temporary = await mkdtemp(join(tmpdir(), "honeycomb-freebuff-"));
        cwd = temporary;
      }
      const cleanup = () => { if (temporary) void rmdir(temporary).catch(() => undefined); };
      const terminalId = await freebuffSessions.open(runId, target, cwd, prompt, pending, cleanup, async (reply) => {
        if (pending()) workflowRuns.submitFreebuffReply({ runId, stepId, reply });
      });
      freebuffTerminalRuns.set(terminalId, runId);
      freebuffHelper.show("model", runId);
      return terminalId;
    } catch (error) {
      if (temporary) void rmdir(temporary).catch(() => undefined);
      throw error;
    } finally { openingSmartFreebuff.delete(runId); }
  });
  handle("copy-workflow-freebuff", (value) => {
    clipboard.writeText(workflowRuns.freebuffPrompt(value));
    const { runId } = asRecord(value) ?? {};
    freebuffHelper.show("workflow", typeof runId === "string" ? runId : undefined);
  });
  handle("submit-workflow-freebuff", (value) => {
    const result = workflowRuns.submitFreebuffReply(value);
    const { runId } = asRecord(value) ?? {};
    if (typeof runId === "string") freebuffHelper.close(runId);
    return result;
  });
  handle("smart-settings", () => smartSettings);
  handle("save-smart-settings", async (value) => {
    const settings = parseSmartSettings(value);
    const file = smartSettingsPath();
    const op = settingsWrites.then(async () => {
      await mkdir(app.getPath("userData"), { recursive: true });
      // A newer saved policy is never replaced by an older revision, and the first policy write keeps a backup.
      await guardPolicyWrite({
        file, backupDir: join(app.getPath("userData"), "usage-backups"),
        policy: settings.routingPolicy, now: () => new Date(),
      });
      await writeFile(`${file}.tmp`, JSON.stringify(settings), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
      smartSettings = settings;
    });
    settingsWrites = op.catch(() => undefined);
    await op;
    void syncRuntimeConfig();
    return settings;
  });
  handle("commit-settings", () => commitSettings);
  handle("save-commit-settings", async (value) => {
    const settings = parseCommitSettings(value);
    const file = commitSettingsPath();
    const op = settingsWrites.then(async () => {
      await mkdir(app.getPath("userData"), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(settings), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
      commitSettings = settings;
    });
    settingsWrites = op.catch(() => undefined);
    await op;
    return settings;
  });
  handle("agent-run-settings", () => agentRunSettings);
  handle("save-agent-run-settings", async (value) => {
    const settings = validateAgentRunSettings(value);
    const file = agentRunSettingsPath();
    const op = settingsWrites.then(async () => {
      await mkdir(app.getPath("userData"), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(settings), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
      agentRunSettings = settings;
    });
    settingsWrites = op.catch(() => undefined);
    await op;
    // Only a persisted limit is published; raising it admits queued turns that now fit.
    runs.wake();
    void syncRuntimeConfig();
    return settings;
  });
  handle("connector-quotas", (force) => Promise.all(
    [...CLI_PROVIDER_IDS.filter((connector) => !connectorPreferences.isHidden(connector)), "freebuff" as const]
      .map((connector) => connectorUsage(connector, force === true)),
  ));
  handle("usage-plan", async () => readFile(new URL("../renderer/usage-plan.md", import.meta.url), "utf8"));
  handle("usage-history", (value) => {
    const raw = asRecord(value) ?? {};
    const number = (key: string) => typeof raw[key] === "number" && Number.isFinite(raw[key]) ? raw[key] as number : undefined;
    const text = (key: string) => typeof raw[key] === "string" && (raw[key] as string).length <= 200 ? raw[key] as string : undefined;
    const query: HistoryQuery = { from: number("from"), to: number("to"), poolId: text("poolId"), connector: text("connector"), model: text("model"), limit: number("limit"),
      offset: number("offset"), granularity: raw.granularity === "hour" ? "hour" : undefined };
    return usageCollector.history(query);
  });
  handle("usage-export", async (format, window) => {
    if (format !== "json" && format !== "csv") throw new Error("Choose JSON or CSV.");
    await usageStore.flush();
    const rows: ReturnType<typeof usageCollector.history> = [];
    if (format === "csv") {
      for (let offset = 0; ; offset += 1_000) {
        const page = usageCollector.history({ offset, limit: 1_000 });
        rows.push(...page);
        if (page.length < 1_000) break;
      }
    }
    const text = format === "json" ? usageStore.exportJson() : rollupCsv(rows);
    const selection = await dialog.showSaveDialog(window, {
      title: "Export usage history",
      defaultPath: join(app.getPath("documents"), `honeycomb-usage.${format === "json" ? "json" : "csv"}`),
      filters: [{ name: format === "json" ? "Honeycomb usage export" : "CSV summary", extensions: [format] }],
    });
    if (selection.canceled || !selection.filePath || window.isDestroyed()) return false;
    await writeFile(selection.filePath, text, { mode: 0o600 });
    return true;
  });
  handle("usage-import", async (_request, window) => {
    const selection = await dialog.showOpenDialog(window, {
      title: "Import usage history", properties: ["openFile"], filters: [{ name: "Honeycomb usage export", extensions: ["json"] }],
    });
    const file = selection.filePaths[0];
    if (selection.canceled || !file || window.isDestroyed()) return undefined;
    const result = usageStore.importJson(await readFile(file, "utf8"));
    await usageStore.flush();
    usageCollector.refresh();
    return result;
  });
  handle("usage-record-manual", (value) => {
    const raw = asRecord(value);
    if (!raw || typeof raw.connector !== "string" || typeof raw.label !== "string") throw new Error("Invalid usage reading.");
    usageCollector.recordManual({
      connector: raw.connector.slice(0, 100), label: raw.label,
      remainingPercent: typeof raw.remainingPercent === "number" ? raw.remainingPercent : undefined,
      resetAt: typeof raw.resetAt === "number" ? raw.resetAt : undefined,
      model: typeof raw.model === "string" ? raw.model.slice(0, 200) : undefined,
      note: typeof raw.note === "string" ? raw.note : undefined,
    });
  });
  handle("freebuff-usage-timer", (value) => {
    const { runId, stepId, active } = asRecord(value) ?? {};
    if (typeof runId !== "string" || typeof active !== "boolean") throw new Error("Invalid usage timer.");
    if (smartWorkflows.find(runId)) smartWorkflows.usageTimer(runId, active);
    else {
      if (typeof stepId !== "string") throw new Error("Choose a workflow step.");
      workflowRuns.usageTimer(runId, stepId, active);
    }
  });
  handle("preview-smart", async (value) => {
    const { task, project, context } = await smartRequest(value);
    return smartWorkflows.preview(task, project, context, smartSettings);
  });
  handle("start-smart", async (value) => {
    const { task, project, context, sourceWorktree } = await smartRequest(value);
    return smartWorkflows.start(task, project, context, smartSettings, sourceWorktree);
  });
  handle("message-smart", async (value) => {
    const { runId, message } = asRecord(value) ?? {};
    const run = typeof runId === "string" ? smartWorkflows.find(runId) : undefined;
    if (run?.finishedAt && run.worktree) {
      const record = worktrees.find(run.worktree.id);
      if (!record || (record.state !== "active" && record.state !== "kept") || !run.folder || !samePath(record.repository, run.folder.path) || worktrees.isChanging(record.id) || !await worktrees.exists(record)) throw new Error("The workflow worktree is no longer available.");
      if (workflowIsBusy()) throw new Error("Finish or stop the running workflow before continuing.");
    }
    smartWorkflows.message(runId, message);
  });
  handle("select-smart-worker", (value) => {
    const { runId, connector, model, revision } = asRecord(value) ?? {};
    return smartWorkflows.selectWorker(runId, connector, model, revision);
  });
  handle("answer-smart", (value) => {
    const { runId, answer } = asRecord(value) ?? {};
    return smartWorkflows.answer(runId, answer);
  });
  handle("resume-smart", (id) => smartWorkflows.resume(id));
  handle("reroute-smart", (id) => {
    if (typeof id === "string" && openingSmartFreebuff.has(id)) throw new Error("Wait for the Freebuff terminal to open, then choose another connector.");
    smartWorkflows.reroute(id);
  });
  handle("open-smart-freebuff", async (id) => {
    const { run, pending, step } = smartWorkflows.pendingFreebuff(id);
    if (openingSmartFreebuff.has(run.id)) throw new Error("This Freebuff handoff is already opening.");
    openingSmartFreebuff.add(run.id);
    let temporary: string | undefined;
    function cleanup() {
      if (temporary) void rmdir(temporary).catch(() => undefined);
    }
    try {
      const target = await findFreebuffCommand();
      smartWorkflows.pendingFreebuff(id);
      let cwd: string;
      if (step.edit && run.folder) {
        const current = run.worktree && worktrees.find(run.worktree.id);
        if (run.worktree && (!current || current.state === "discarded" || !await worktrees.exists(current))) {
          throw new Error("The workflow worktree is no longer available.");
        }
        smartWorkflows.pendingFreebuff(id);
        const worktree = current ?? await worktrees.create(run.folder.path);
        await smartWorkflows.attachFreebuffWorktree(id, worktree);
        await workspace.flush();
        cwd = worktree.path;
      } else {
        temporary = await mkdtemp(join(tmpdir(), "honeycomb-freebuff-"));
        cwd = temporary;
      }
      const terminalId = await freebuffSessions.open(run.id, target, cwd, pending.prompt, () => {
        return !quitting && !resetting && run.status === "waiting" && run.smart.pending === pending;
      }, cleanup, async (reply) => {
        const current = smartWorkflows.pendingFreebuff(run.id);
        if (current.pending !== pending) return;
        const record = step.edit && run.worktree ? worktrees.find(run.worktree.id) : undefined;
        const diff = record ? await worktrees.diff(record).catch(() => undefined) : undefined;
        if (smartWorkflows.pendingFreebuff(run.id).pending !== pending) return;
        smartWorkflows.replyFreebuff(run.id, reply, undefined, diff);
      });
      freebuffTerminalRuns.set(terminalId, run.id);
      freebuffHelper.show("model", run.id);
      return terminalId;
    } catch (error) {
      cleanup();
      throw error;
    } finally {
      openingSmartFreebuff.delete(run.id);
    }
  });
  handle("copy-smart-freebuff", (value) => {
    const { runId, item } = asRecord(value) ?? {};
    const { pending } = smartWorkflows.pendingFreebuff(runId);
    if (item !== "model" && item !== "task") throw new Error("Choose which Freebuff text to copy.");
    clipboard.writeText(item === "model" ? "/model" : pending.prompt);
    freebuffHelper.show(item === "model" ? "manual-model" : "task", runId as string);
  });
  handle("reply-smart-freebuff", async (value) => {
    const { runId, reply, model } = asRecord(value) ?? {};
    const { run, step } = smartWorkflows.pendingFreebuff(runId);
    if (openingSmartFreebuff.has(run.id)) throw new Error("Wait for the Freebuff terminal to open before submitting.");
    if (typeof reply !== "string" || !reply.trim() || reply.trim().length > MAX_FREEBUFF_REPLY || reply.includes("\0")) {
      throw new Error("Enter a completed Freebuff reply.");
    }
    const record = step.edit && run.worktree ? worktrees.find(run.worktree.id) : undefined;
    const diff = record ? await worktrees.diff(record).catch(() => undefined) : undefined;
    smartWorkflows.replyFreebuff(runId, reply, model, diff);
  });
  handle("freebuff-terminal-input", (value) => {
    const { id, data, enter } = asRecord(value) ?? {};
    freebuffSessions.input(id, data, enter);
  });
  handle("resize-freebuff-terminal", (value) => {
    const { id, cols, rows } = asRecord(value) ?? {};
    freebuffSessions.resize(id, cols, rows);
  });
  handle("close-freebuff-terminal", (id) => freebuffSessions.closeFromUser(id));
  handle("runtime-run", async (runId) => {
    if (runId !== undefined && (typeof runId !== "string" || runId.length > 128)) throw new Error("Invalid run ID.");
    return await runtimeCall("get_run", runId ? { runId } : { latest: true }) as RuntimeRunView | undefined;
  });
  handle("runtime-list", async () => await runtimeCall("list_runs", { limit: 20 }) as RuntimeRunView[]);
  handle("runtime-cancel", async (runId) => {
    if (typeof runId !== "string" || !runId) throw new Error("Invalid run ID.");
    return await runtimeCall("cancel_run", { runId }) as RuntimeRunView | undefined;
  });
  handle("mcp-setup-status", () => mcpSetupStatus());
  handle("mcp-setup-codex", () => setupCodexMcp());
  handle("copy-mcp-setup-command", () => clipboard.writeText(mcpSetupCommand()));
  handle("mcp-setup-freebuff", () => setupFreebuffMcp());
  handle("copy-mcp-freebuff-config", () => clipboard.writeText(freebuffMcp.copyText()));
  handle("sidebar-menu", async (request, window) => {
    const { target, id, x, y } = asRecord(request) ?? {};
    if ((target !== "project" && target !== "chat" && target !== "workflow") || typeof id !== "string" ||
        typeof x !== "number" || typeof y !== "number" || !Number.isSafeInteger(x) || !Number.isSafeInteger(y)) {
      throw new Error("Invalid sidebar action.");
    }
    const project = target === "project" ? projects.find((entry) => entry.path === id) : undefined;
    const turns = target === "chat" ? runs.conversation(id) : [];
    const run = turns[0];
    const workflow = target === "workflow" ? workflowRuns.find(id) ?? smartWorkflows.find(id) : undefined;
    if (!project && !run && !workflow) return false;

    const label = project ? "Remove project" : "Delete chat";
    const { width, height } = window.getContentBounds();
    const chosen = await new Promise<boolean>((resolve) => {
      Menu.buildFromTemplate([{
        label,
        enabled: !turns.some((turn) => turn.status === "running" || turn.status === "stopping") &&
          (!workflow || !["running", "waiting", "stopping"].includes(workflow.status)),
        click: () => resolve(true),
      }]).popup({
        window,
        x: Math.min(Math.max(0, x), width),
        y: Math.min(Math.max(0, y), height),
        callback: () => setImmediate(resolve, false),
      });
    });
    if (!chosen || window.isDestroyed()) return false;

    const sessions = run ? await findClaudeSessions(claudeSessionIds(id, runs.history())) : [];
    const { response, checkboxChecked } = await dialog.showMessageBox(window, {
      type: "warning",
      title: label,
      message: project ? `Remove ${project.name} from Honeycomb?` : "Delete this chat?",
      detail: project ? "The folder, files, and chat history will be kept." : "All messages in this conversation will be deleted.",
      ...(sessions.length && { checkboxLabel: "Also delete Claude Code's saved copy of this chat", checkboxChecked: true }),
      buttons: ["Cancel", project ? "Remove" : "Delete"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return false;
    if (project) return removeProject(id);
    if (workflow) return workflowRuns.find(id) ? workflowRuns.deleteRun(id) : smartWorkflows.deleteRun(id);
    const deleted = await runs.deleteChat(id, () => workspace.save(workspaceState()));
    if (deleted && checkboxChecked) {
      await deleteClaudeSessions(sessions).catch((error: unknown) => {
        console.error("Could not delete Claude Code's saved session.", error);
        dialog.showErrorBox("Claude Code's copy was not deleted",
          `The chat was deleted from Honeycomb. Claude Code's copy is still in:\n${sessions.map(({ folder }) => folder).join("\n")}`);
      });
    }
    return deleted;
  });
}

function createWindow() {
  const window = new BrowserWindow({
    title: profile ? `Honeycomb (${profile})` : "Honeycomb",
    icon: APP_ICON,
    width: 1240,
    height: 820,
    minWidth: 770,
    minHeight: 600,
    backgroundColor: "#0b0e14",
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  });
  mainWindow = window;
  watchWindow(window);
  if (profile) window.on("page-title-updated", (event) => event.preventDefault());
  window.webContents.on("before-input-event", (event, input) => {
    const action = zoomShortcut(input, process.platform);
    if (!action) return;
    event.preventDefault();
    if (input.type !== "keyDown") return;
    const level = window.webContents.getZoomLevel();
    window.webContents.setZoomLevel(action === "reset" ? 0 : Math.max(-3, Math.min(3, level + (action === "in" ? 0.5 : -0.5))));
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("will-frame-navigate", (event) => event.preventDefault());
  window.once("ready-to-show", () => window.show());
  window.once("closed", () => {
    mainWindow = undefined;
    freebuffHelper.close();
    if (process.platform !== "darwin" && BrowserWindow.getAllWindows().length) app.quit();
  });
  void window.loadURL(APP_URL);
}

if (isOnlyCopy) void app.whenReady().then(async () => {
  let erased = false;
  try {
    erased = await applyFactoryReset(app.getPath("userData"), async () => {
      // Also clear the browser partition left by the removed Copilot Web connector.
      for (const browser of [session.defaultSession, session.fromPartition("persist:honeycomb-copilot-web")]) {
        await browser.clearData();
        await browser.clearAuthCache();
      }
    });
  } catch (error) {
    console.error("Could not finish the factory reset", error);
    dialog.showErrorBox("Factory reset could not finish", "Close any programs using Honeycomb’s data and reopen Honeycomb to retry.");
    app.exit(1);
    return;
  }
  if (erased && accounts.current()) {
    accounts.forget();
    app.relaunch();
    app.exit(0);
    return;
  }
  let restored = false;
  try {
    restored = await applyPendingRestore(app.getPath("userData"), async () => {
      // The runtime outlives the window and keeps its database open.
      const dataDir = runtimeDataDir();
      const token = await readOwnerToken(dataDir);
      if (token) await stopRuntime({ dataDir, endpoint: runtimeEndpointPath(dataDir), token });
    });
  } catch (error) {
    console.error("Could not finish restoring the backup", error);
    dialog.showErrorBox("The backup could not be restored", "Close any programs using Honeycomb’s data and reopen Honeycomb to retry. Your earlier data is kept.");
    app.exit(1);
    return;
  }
  await appSettings.load().catch((error) => console.error("Could not read app settings", error));
  await backups.load().catch((error) => console.error("Could not read backup settings", error));
  configureManagedConnectorPaths(app.getPath("userData"));
  configureManagedFreebuff(app.getPath("userData"));
  nativeTheme.themeSource = "dark";
  // Match electron-builder's appId so Windows groups the window with Honeycomb's shortcut.
  if (process.platform === "win32") app.setAppUserModelId("com.ryryguy2.honeycomb");
  app.dock?.setIcon(APP_ICON);
  await usageLedger.load().catch((error) => console.error("Could not read usage ledger", error));
  await usageStore.load().catch((error) => console.error("Could not read usage journal", error));
  usageCollector.refresh();
  const saved = await workspace.load();
  if (saved) {
    projects = saved.projects;
    folder = projects.find((project) => project.path === saved.folder?.path);
    worktrees.restore(saved.worktrees ?? []);
    runs.restore(saved.runs);
    for (const run of runs.history()) {
      const worktree = run.worktree;
      const record = worktree && worktrees.find(worktree.id);
      if (worktree && record) run.worktree = { ...worktree, state: record.state };
    }
    if (saved.mode === "chat") mode = "chat";
    void workspace.save(workspaceState());
  }
  const [savedWorkflows, savedSmart] = await Promise.all([workflowRunStore.load(), smartRunStore.load()]);
  for (const run of [...savedWorkflows, ...savedSmart]) {
    const record = run.worktree && worktrees.find(run.worktree.id);
    if (record && run.worktree) run.worktree.state = record.state;
  }
  workflowRuns.restore(savedWorkflows);
  smartWorkflows.restore(savedSmart);
  for (const run of runs.history()) usageLedger.recordRun(run);
  for (const run of [...workflowRuns.history(), ...smartWorkflows.history()]) usageLedger.recordWorkflow(run);
  void usageLedger.save().catch(() => undefined);
  // The old ledger is kept untouched; its runs are copied once as legacy history, then live history is journaled.
  try {
    usageCollector.importLegacy(usageLedger.runs());
    for (const workflow of usageLedger.workflows()) usageCollector.recordWorkflow(workflow);
    for (const run of runs.history()) usageCollector.recordRun(run);
    void usageStore.backup().catch((error) => console.error("Could not back up usage journal", error));
  } catch (error) { console.error("Could not migrate usage history", error); }
  const savedGraphExecutions = await agentGraphs.listExecutions();
  for (const issue of savedGraphExecutions.issues) console.error("Could not read graph execution", issue.file, issue.error);
  graphExecutions.restore(savedGraphExecutions.executions.map((entry) => entry.data));
  await checkpoints.markInterrupted().catch((error) => console.error("Could not update checkpoints", error));
  void smartRunStore.save(smartWorkflows.history());
  try {
    smartSettings = parseSmartSettings(JSON.parse(await readFile(smartSettingsPath(), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Could not read Smart settings", error);
  }
  try {
    commitSettings = parseCommitSettings(JSON.parse(await readFile(commitSettingsPath(), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Could not read commit settings", error);
  }
  try {
    agentRunSettings = parseAgentRunSettings(JSON.parse(await readFile(agentRunSettingsPath(), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Could not read agent run settings", error);
  }
  await workflowStore.importLegacy(projects.map((project) => project.path)).catch((error) => {
    console.error("Could not finish importing project workflows", error);
  });
  try { kiloFreeOnly = JSON.parse(await readFile(join(app.getPath("userData"), "kilo-free-only.json"), "utf8")) !== false; } catch { /* Default to free models. */ }
  await Promise.all([
    chatProfiles.load().catch((error) => console.error("Could not read chat connections", error)),
    connectorPreferences.load().catch((error) => console.error("Could not read connector preferences", error)),
    ...CLI_PROVIDER_IDS.map(async (providerId) => {
    try {
      selectedModels[providerId] = modelParsers[providerId](await readFile(modelFile(providerId), "utf8"));
    } catch {
      // The default applies when there is no saved selection.
    }
  })]);
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  serveRenderer();
  registerHandlers();
  if (!profile) app.setAsDefaultProtocolClient("honeycomb");
  // The runtime starts without a window and keeps accepted jobs after the window closes.
  void runtimeHandleReady().then(() => syncRuntimeConfig()).catch((error) => {
    console.error("Could not start the Honeycomb background runtime", error);
  });
  setInterval(() => void pollRuntimeRuns(), 5_000);
  const initialLink = process.argv.find((value) => value.startsWith("honeycomb://"));
  if (initialLink) setTimeout(() => handleRuntimeLink(initialLink), 500);
  createWindow();
  const backUp = () => void flushSavedState().then(() => backups.runIfDue()).catch((error) => console.error("Could not back up", error));
  backUp();
  setInterval(backUp, 60 * 60 * 1000);
  if (restored && mainWindow) void dialog.showMessageBox(mainWindow, { type: "info", title: "Honeycomb", message: "Your backup has been restored." });
  const damaged = workspace.damaged();
  if (damaged) dialog.showErrorBox("Chat history could not be read",
    `Honeycomb started with an empty history. The damaged file was kept:\n${damaged}\n\nIf you use backups, restore one under Settings → Your data.`);
  app.on("activate", () => {
    if (!mainWindow && !resetting && !quitting) createWindow();
  });
}).catch((error: unknown) => {
  console.error("Honeycomb could not start", error);
  dialog.showErrorBox("Honeycomb could not start", `${error instanceof Error ? error.message : String(error)}\n\nYour data has not been changed. Details are in honeycomb.log in Honeycomb's data folder.`);
  app.exit(1);
});

/** Writes everything still waiting to be saved. */
function flushSavedState() {
  return Promise.allSettled([
    workspace.flush(), workflowRunStore.flush(), smartRunStore.flush(), usageLedger.flush(), usageStore.flush(), settingsWrites,
  ]);
}

app.on("window-all-closed", () => {
  // The background runtime is a separate process, so window closure never cancels accepted jobs.
  if (process.platform !== "darwin") app.quit();
});

app.on("second-instance", (_event, argv) => {
  const link = argv.find((value) => value.startsWith("honeycomb://"));
  if (link) handleRuntimeLink(link);
  else openRuntimeRun();
});

app.on("open-url", (event, url) => {
  event.preventDefault();
  handleRuntimeLink(url);
});

app.on("before-quit", (event) => {
  if (quitting) {
    if (runs.hasActiveRun() || workflowIsBusy() || graphExecutions.hasActive() || connectorJobs.size || graphJobs.size) event.preventDefault();
    return;
  }
  event.preventDefault();
  quitting = true;
  connectorAbort.abort();
  void (async () => {
    // Close waiting gates first, then let the run service finish the active provider process.
    connectorSetup.closeAll();
    freebuffSessions.closeAll();
    freebuffHelper.close();
    await Promise.allSettled([workflowRuns.shutdown(), smartWorkflows.shutdown(), graphExecutions.shutdown()]);
    await Promise.allSettled([runs.shutdown(), ...connectorJobs, ...graphJobs]);
    await flushSavedState();
    app.quit();
  })();
});
