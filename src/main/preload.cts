import electron = require("electron");
import type { IpcRendererEvent } from "electron";
import type { ConnectorSetupEvent, DocumentChangeEvent, FreebuffTerminalEvent, GraphChange, HoneycombApi, IpcCalls, Run, WorkflowChange } from "../shared/contracts.js" with { "resolution-mode": "import" };

const { contextBridge, ipcRenderer } = electron;

function invoke<Channel extends keyof IpcCalls>(
  channel: Channel,
  ...args: Parameters<IpcCalls[Channel]>
): Promise<ReturnType<IpcCalls[Channel]>> {
  return ipcRenderer.invoke(`honeycomb:${channel}`, ...args);
}

const api: HoneycombApi = {
  connectorSetupInfo: (id) => invoke("connector-setup-info", id),
  openConnectorSetup: (request) => invoke("open-connector-setup", request),
  connectorSetupInput: (request) => invoke("connector-setup-input", request),
  resizeConnectorSetup: (request) => invoke("resize-connector-setup", request),
  closeConnectorSetup: (id) => invoke("close-connector-setup", id),
  onConnectorSetup: (callback) => {
    const listener = (_event: IpcRendererEvent, value: ConnectorSetupEvent) => callback(value);
    ipcRenderer.on("honeycomb:connector-setup", listener);
    return () => ipcRenderer.removeListener("honeycomb:connector-setup", listener);
  },
  freebuffUsageTimer: (request) => invoke("freebuff-usage-timer", request),
  usageHistory: (query) => invoke("usage-history", query),
  usagePlan: () => invoke("usage-plan"),
  exportUsage: (format) => invoke("usage-export", format),
  importUsage: () => invoke("usage-import"),
  recordManualUsage: (request) => invoke("usage-record-manual", request),
  copyInstallCommand: (command) => invoke("copy-install-command", command),
  copyWorkflowCommand: (id) => invoke("copy-workflow-command", id),
  getState: () => invoke("state"),
  runCapacity: () => invoke("run-capacity"),
  factoryReset: () => invoke("factory-reset"),
  appInfo: () => invoke("app-info"),
  checkUpdates: (manual) => invoke("check-updates", manual),
  setUpdateChecks: (automatic) => invoke("set-update-checks", automatic),
  openReleasePage: () => invoke("open-release-page"),
  dismissWelcome: () => invoke("dismiss-welcome"),
  acceptTerms: () => invoke("accept-terms"),
  signIn: () => invoke("sign-in"),
  cancelSignIn: () => invoke("cancel-sign-in"),
  skipSignIn: () => invoke("skip-sign-in"),
  signOut: () => invoke("sign-out"),
  backupStatus: () => invoke("backup-status"),
  enableBackups: (passphrase) => invoke("enable-backups", passphrase),
  backUpNow: () => invoke("back-up-now"),
  disableBackups: () => invoke("disable-backups"),
  restoreBackup: (passphrase) => invoke("restore-backup", passphrase),
  exportData: () => invoke("export-data"),
  legalDocument: (name) => invoke("legal-document", name),
  copyDiagnostics: () => invoke("copy-diagnostics"),
  openDataFolder: () => invoke("open-data-folder"),
  reportProblem: () => invoke("report-problem"),
  reportError: (error) => invoke("report-error", error),
  reloadWindow: () => invoke("reload-window"),
  inspectProviders: () => invoke("inspect-providers"),
  chatProfiles: () => invoke("chat-profiles"),
  saveChatProfile: (profile) => invoke("save-chat-profile", profile),
  removeChatProfile: (id) => invoke("remove-chat-profile", id),
  removeConnector: (id) => invoke("remove-connector", id),
  restoreConnector: (id) => invoke("restore-connector", id),
  testChatProfile: (selection) => invoke("test-chat-profile", selection),
  testConnectors: () => invoke("test-connectors"),
  installOpenCode: () => invoke("install-opencode"),
  listModels: (providerId) => invoke("list-models", providerId),
  listOpenCodeEfforts: (model) => invoke("list-opencode-efforts", model),
  setKiloFreeOnly: (value) => invoke("set-kilo-free-only", value),
  setModel: (selection) => invoke("set-model", selection),
  listOpenCodeModels: () => invoke("list-models", "opencode"),
  setOpenCodeModel: (model) => invoke("set-model", { providerId: "opencode", model }),
  testOpenCode: () => invoke("test-opencode"),
  chooseFolder: () => invoke("choose-folder"),
  setMode: (mode) => invoke("set-mode", mode),
  selectProject: (path) => invoke("select-project", path),
  startRun: (request) => invoke("start-run", request),
  continueRun: (request) => invoke("continue-run", request),
  listCheckpoints: () => invoke("list-checkpoints"),
  exportCheckpoint: (id) => invoke("export-checkpoint", id),
  exportCheckpointJson: (id) => invoke("export-checkpoint-json", id),
  importCheckpoint: () => invoke("import-checkpoint"),
  resumeCheckpoint: (request) => invoke("resume-checkpoint", request),
  openReplyLink: (url) => invoke("open-reply-link", url),
  stopRun: (runId) => invoke("stop-run", runId),
  keepWorktree: (worktreeId) => invoke("keep-worktree", worktreeId),
  reviewWorktreeApply: (id) => invoke("review-worktree-apply", id),
  applyWorktree: (request) => invoke("apply-worktree", request),
  openFreebuff: (request) => invoke("open-freebuff", request),
  reviewFreebuff: (id) => invoke("review-freebuff", id),
  copyFreebuffModel: () => invoke("copy-freebuff-model"),
  copyFreebuffExport: () => invoke("copy-freebuff-export"),
  discardWorktree: (worktreeId) => invoke("discard-worktree", worktreeId),
  showSidebarMenu: (request) => invoke("sidebar-menu", request),
  listAgentGraphs: () => invoke("list-agent-graphs"),
  readAgentGraph: (id) => invoke("read-agent-graph", id),
  readAgentGraphLayout: (id) => invoke("read-agent-graph-layout", id),
  saveAgentGraph: (request) => invoke("save-agent-graph", request),
  saveAgentGraphLayout: (request) => invoke("save-agent-graph-layout", request),
  deleteAgentGraph: (request) => invoke("delete-agent-graph", request),
  migrateAgentGraphs: () => invoke("migrate-agent-graphs"),
  graphTemplates: () => invoke("graph-templates"),
  readWorkflowGraphLayout: (scope) => invoke("read-workflow-graph-layout", scope),
  saveWorkflowGraphLayout: (request) => invoke("save-workflow-graph-layout", request),
  listGraphExecutions: () => invoke("list-graph-executions"),
  readGraphExecution: (id) => invoke("read-graph-execution", id),
  deleteGraphExecution: (request) => invoke("delete-graph-execution", request),
  startGraphExecution: (request) => invoke("start-graph-execution", request),
  stopGraphExecution: (request) => invoke("stop-graph-execution", request),
  retryGraphAgent: (request) => invoke("retry-graph-agent", request),
  delegateGraphTask: (request) => invoke("delegate-graph-task", request),
  approveGraphDelegation: (request) => invoke("approve-graph-delegation", request),
  addGraphAgent: (request) => invoke("add-graph-agent", request),
  updateGraphAgent: (request) => invoke("update-graph-agent", request),
  removeGraphAgent: (request) => invoke("remove-graph-agent", request),
  addGraphEdge: (request) => invoke("add-graph-edge", request),
  removeGraphEdge: (request) => invoke("remove-graph-edge", request),
  listWorkflows: () => invoke("list-workflows"),
  workflowTemplates: () => invoke("workflow-templates"),
  planWorkflow: (request) => invoke("plan-workflow", request),
  saveWorkflow: (workflow) => invoke("save-workflow", workflow),
  deleteWorkflow: (id) => invoke("delete-workflow", id),
  listWorkflowRuns: () => invoke("list-workflow-runs"),
  startWorkflow: (id) => invoke("start-workflow", id),
  runWorkflowCommand: (request) => invoke("run-workflow-command", request),
  stopWorkflow: (runId) => invoke("stop-workflow", runId),
  continueWorkflow: (request) => invoke("continue-workflow", request),
  decideWorkflow: (request) => invoke("workflow-decision", request),
  openWorkflowFreebuff: (request) => invoke("open-workflow-freebuff", request),
  copyWorkflowFreebuff: (request) => invoke("copy-workflow-freebuff", request),
  submitWorkflowFreebuff: (request) => invoke("submit-workflow-freebuff", request),
  smartSettings: () => invoke("smart-settings"),
  saveSmartSettings: (request) => invoke("save-smart-settings", request),
  commitSettings: () => invoke("commit-settings"),
  saveCommitSettings: (request) => invoke("save-commit-settings", request),
  agentRunSettings: () => invoke("agent-run-settings"),
  saveAgentRunSettings: (request) => invoke("save-agent-run-settings", request),
  connectorQuotas: (refresh) => invoke("connector-quotas", refresh),
  previewSmart: (request) => invoke("preview-smart", request),
  startSmart: (request) => invoke("start-smart", request),
  messageSmart: (request) => invoke("message-smart", request),
  answerSmart: (request) => invoke("answer-smart", request),
  selectSmartWorker: (request) => invoke("select-smart-worker", request),
  resumeSmart: (id) => invoke("resume-smart", id),
  rerouteSmart: (id) => invoke("reroute-smart", id),
  openSmartFreebuff: (id) => invoke("open-smart-freebuff", id),
  copySmartFreebuff: (request) => invoke("copy-smart-freebuff", request),
  replySmartFreebuff: (request) => invoke("reply-smart-freebuff", request),
  freebuffTerminalInput: (request) => invoke("freebuff-terminal-input", request),
  resizeFreebuffTerminal: (request) => invoke("resize-freebuff-terminal", request),
  closeFreebuffTerminal: (id) => invoke("close-freebuff-terminal", id),
  runtimeRun: (runId) => invoke("runtime-run", runId),
  runtimeList: () => invoke("runtime-list"),
  runtimeCancel: (runId) => invoke("runtime-cancel", runId),
  mcpSetupStatus: () => invoke("mcp-setup-status"),
  setupCodexMcp: () => invoke("mcp-setup-codex"),
  copyMcpSetupCommand: () => invoke("copy-mcp-setup-command"),
  setupFreebuffMcp: () => invoke("mcp-setup-freebuff"),
  copyFreebuffMcpConfig: () => invoke("copy-mcp-freebuff-config"),
  listDocumentTree: (projectPath) => invoke("documents-list-tree", projectPath),
  readDocumentOverview: (request) => invoke("documents-read-overview", request),
  readDocument: (request) => invoke("documents-read", request),
  writeDocument: (request) => invoke("documents-write", request),
  createDocumentFolder: (request) => invoke("documents-create-folder", request),
  createDocumentFile: (request) => invoke("documents-create-document", request),
  renameDocument: (request) => invoke("documents-rename", request),
  moveDocument: (request) => invoke("documents-move", request),
  deleteDocument: (request) => invoke("documents-delete", request),
  refreshDocumentOverview: (request) => invoke("documents-refresh-overview", request),
  searchDocuments: (request) => invoke("documents-search", request),
  sendDocumentChat: (request) => invoke("document-chat-send", request),
  applyDocumentChat: (request) => invoke("document-chat-apply", request),
  discardDocumentChat: (request) => invoke("document-chat-discard", request),
  undoDocumentChat: (request) => invoke("document-chat-undo", request),
  documentChatHistory: (request) => invoke("document-chat-history", request),
  documentChatPending: (request) => invoke("document-chat-pending", request),
  onDocumentChanged(callback) {
    const listener = (_event: IpcRendererEvent, event: DocumentChangeEvent) => callback(event);
    ipcRenderer.on("honeycomb:document-changed", listener);
    return () => ipcRenderer.removeListener("honeycomb:document-changed", listener);
  },
  onRuntimeRun(callback) {
    const listener = (_event: IpcRendererEvent, value: { runId: string }) => callback(value);
    ipcRenderer.on("honeycomb:runtime-run", listener);
    return () => ipcRenderer.removeListener("honeycomb:runtime-run", listener);
  },
  onFreebuffTerminal(callback) {
    const listener = (_event: IpcRendererEvent, event: FreebuffTerminalEvent) => callback(event);
    ipcRenderer.on("honeycomb:freebuff-terminal", listener);
    return () => ipcRenderer.removeListener("honeycomb:freebuff-terminal", listener);
  },
  onRunChanged(callback) {
    const listener = (_event: IpcRendererEvent, run: Run) => callback(run);
    ipcRenderer.on("honeycomb:run-changed", listener);
    return () => ipcRenderer.removeListener("honeycomb:run-changed", listener);
  },
  onWorkflowChanged(callback) {
    const listener = (_event: IpcRendererEvent, change: WorkflowChange) => callback(change);
    ipcRenderer.on("honeycomb:workflow-changed", listener);
    return () => ipcRenderer.removeListener("honeycomb:workflow-changed", listener);
  },
  onGraphChanged(callback) {
    const listener = (_event: IpcRendererEvent, change: GraphChange) => callback(change);
    ipcRenderer.on("honeycomb:graph-changed", listener);
    return () => ipcRenderer.removeListener("honeycomb:graph-changed", listener);
  },
};

contextBridge.exposeInMainWorld("honeycomb", api);
