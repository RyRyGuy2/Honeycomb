import { join } from "node:path";
import type { GraphDefinition, GraphExecution, StoredGraph } from "../shared/agent-graph.js";
import type { Connector, ProjectFolder, Run, RunDiff, SmartRunRequest, WorkflowRun, WorktreeState } from "../shared/contracts.js";
import type { QuotaWindow } from "../shared/contracts.js";
import type { RemoteCommands } from "../service/remote-commands.js";
import { createRemoteCommands } from "../service/remote-commands.js";
import type { RemoteAccess, RemoteAccessHost } from "../service/remote-access.js";
import { createRemoteAccess } from "../service/remote-access.js";

/** The desktop services the remote gateway is allowed to reach. */
export interface RemoteServiceHost {
  userData: string;
  computerName: string;
  projects(): ProjectFolder[];
  inspectConnectors(): Promise<Connector[]>;
  runs(): Run[];
  runById(runId: string): Run | undefined;
  startRun(folder: ProjectFolder | undefined, request: unknown): string;
  stopRun(runId: string): void;
  worktrees(): {
    records(): Array<{ id: string; repository: string; branch: string; state: WorktreeState; baseCommit: string; path: string; createdAt: string }>;
    find(id: string): { id: string; branch: string; repository: string; state: WorktreeState; path: string } | undefined;
    keep(id: string): boolean;
    reviewApply(id: string): Promise<{ token: string; branch: string; targetCommit: string; patch: string }>;
    apply(id: string, token: string): Promise<{ status: "stale" | "applied"; branch?: string; commit?: string }>;
    discard(id: string): Promise<boolean>;
    diff(worktree: { id: string; branch: string; path: string; baseCommit: string; state: WorktreeState }): Promise<RunDiff>;
    isChanging(id: string): boolean;
  };
  graphs(): Promise<StoredGraph<GraphDefinition>[]>;
  executions(): GraphExecution[];
  executionService(): {
    find(id: string): GraphExecution | undefined;
    start(value: unknown): Promise<GraphExecution>;
    stop(value: unknown): void;
    retry(value: unknown): GraphExecution;
    approve(value: unknown): GraphExecution;
    hasActive(): boolean;
  };
  workflows(): WorkflowRun[];
  workflowService(): {
    find(id: string): WorkflowRun | undefined;
    decide(value: unknown): void;
  };
  smartService(): {
    find(id: string): WorkflowRun | undefined;
    start(request: SmartRunRequest, folder: ProjectFolder | undefined, context: string): string;
    message(id: unknown, value: unknown): void;
    answer(id: unknown, value: unknown): Promise<void>;
    resume(id: unknown): void;
    reroute(id: unknown): void;
  };
  workflowBusy(): boolean;
  selectedModel(providerId: string): string;
  publishWorktreeState(id: string): Promise<void>;
  quotas(): Promise<Array<{ connector: string; status: string; windows: QuotaWindow[] }>>;
  log(message: string): void;
}

export interface RemoteIntegration {
  /** Attaches the running desktop's services; nothing is served until this runs. */
  register(host: RemoteServiceHost): void;
  /** The gateway once `register` has run; throws before that. */
  ready(): RemoteAccess;
}

/**
 * Connects Remote access to the running desktop. Nothing here starts a second
 * provider engine: every command reaches the same services the IPC handlers use.
 */
export function createRemoteIntegration(options: { webAppDirectory?: string } = {}): RemoteIntegration {
  let host: RemoteServiceHost | undefined;
  let access: RemoteAccess | undefined;
  let commands: RemoteCommands | undefined;

  function requireHost() {
    if (!host) throw new Error("Remote access is not ready yet.");
    return host;
  }

  /**
   * Provider detection runs the CLIs, so it is cached briefly: a snapshot and the
   * commands that follow it must not each re-probe every connector.
   */
  let connectorCache: { at: number; connectors: Connector[] } | undefined;
  async function connectors() {
    const services = requireHost();
    if (connectorCache && Date.now() - connectorCache.at < 30_000) return connectorCache.connectors;
    const fresh = [...await services.inspectConnectors()];
    connectorCache = { at: Date.now(), connectors: fresh };
    return fresh;
  }

  function folderForWorktree(worktreeId: string): ProjectFolder | undefined {
    const services = requireHost();
    const record = services.worktrees().find(worktreeId);
    if (!record) return undefined;
    return services.projects().find((project) => project.path === record.repository);
  }

  const integration: RemoteIntegration = {
    register(value) {
      host = value;
      commands = createRemoteCommands({
        runs: {
          start: (folder, request) => value.startRun(folder, request),
          stop: (runId) => value.stopRun(runId),
          runById: (runId) => value.runById(runId),
          conversation: (id) => value.runs()
            .filter((run) => (run.conversationId ?? run.id) === id)
            .sort((a, b) => (a.turnIndex ?? 0) - (b.turnIndex ?? 0)),
        },
        worktrees: {
          find: (id) => value.worktrees().find(id),
          apply: (id, token) => value.worktrees().apply(id, token),
          discard: (id) => value.worktrees().discard(id),
          keep: (id) => value.worktrees().keep(id),
          isChanging: (id) => value.worktrees().isChanging(id),
          diff: (worktree) => value.worktrees().diff(worktree),
        },
        executions: value.executionService(),
        graphs: { readGraph: async (id) => (await value.graphs()).find((graph) => graph.data.id === id) },
        workflows: value.workflowService(),
        smart: value.smartService(),
        workflowBusy: () => value.workflowBusy(),
        connectors: () => connectors(),
        selectedModel: (providerId) => value.selectedModel(providerId),
        worktreeProject: (id) => folderForWorktree(id),
        runProject: (runId) => value.runById(runId)?.folder,
        executionProject: (executionId) => value.executions().find((execution) => execution.id === executionId)?.folder,
        workflowProject: (runId) => value.workflows().find((run) => run.id === runId)?.folder,
        publishWorktreeState: (id) => value.publishWorktreeState(id),
      });
      const hostOptions: RemoteAccessHost = {
        computerName: () => value.computerName,
        userData: () => value.userData,
        settingsPath: () => join(value.userData, "remote-settings.json"),
        devicesPath: () => join(value.userData, "remote-devices.json"),
        operationsPath: () => join(value.userData, "remote-operations.json"),
        ...(options.webAppDirectory ? { webAppDirectory: options.webAppDirectory } : {}),
        projects: () => value.projects(),
        inspectConnectors: () => connectors(),
        runs: () => value.runs(),
        worktrees: () => value.worktrees().records(),
        graphs: () => value.graphs(),
        executions: () => value.executions(),
        workflows: () => value.workflows(),
        async diffs() {
          const map = new Map<string, RunDiff | undefined>();
          for (const record of value.worktrees().records()) {
            if (record.state === "discarded") continue;
            map.set(record.id, await value.worktrees().diff(record).catch(() => undefined));
          }
          return map;
        },
        async usage() {
          const quotas = await value.quotas();
          const windows: Array<{
            connector: string; label: string; remaining: number; unit: string;
            source?: "reported" | "estimated" | "manual"; resetsAt?: number; detail?: string;
          }> = [];
          const unknown: string[] = [];
          for (const quota of quotas) {
            if (quota.status !== "available" || !quota.windows.length) {
              unknown.push(quota.connector);
              continue;
            }
            for (const window of quota.windows) {
              windows.push({
                connector: quota.connector,
                label: window.label,
                remaining: window.remaining,
                unit: window.unit,
                ...(window.source ? { source: window.source } : {}),
                ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
                ...(window.detail ? { detail: window.detail } : {}),
              });
            }
          }
          return { checkedAt: new Date().toISOString(), windows, unknown };
        },
        commands: () => commands!,
        hostBusy: () => value.workflowBusy(),
        worktreeProject: (id) => folderForWorktree(id),
        reviewApply: (id) => value.worktrees().reviewApply(id),
        log: (message) => value.log(message),
      };
      access = createRemoteAccess(hostOptions);
    },
    ready() {
      if (!access) throw new Error("Remote access is not ready yet.");
      return access;
    },
  };
  return integration;
}
