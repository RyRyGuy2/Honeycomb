import type { GraphDefinition, GraphExecution, StoredGraph } from "../shared/agent-graph.js";
import type { Connector, ProviderId, Run, WorkflowRun } from "../shared/contracts.js";
import { conversationId, runMode } from "../shared/conversations.js";
import { supportsWorktreeEditing } from "../shared/editing.js";
import {
  REMOTE_PROTOCOL_VERSION, REMOTE_COMMAND_TIER, projectIdForPath,
} from "../shared/remote-contracts.js";
import type {
  RemoteCapabilities, RemoteCommandName, RemoteConnector, RemoteConversationSummary, RemoteDeviceSummary,
  RemoteDiffFile, RemoteExecution, RemoteExecutionAgent, RemoteGraphSummary, RemoteProject, RemoteReview,
  RemoteRunDetail, RemoteRunEvent, RemoteRunSummary, RemoteSnapshot, RemoteWorkflowSummary, RemoteWorktree,
} from "../shared/remote-contracts.js";
import type { DiffFile, RunDiff } from "../shared/contracts.js";

/** A phone transcript is bounded; a long coding turn is summarized at the tail. */
const MAX_REMOTE_EVENTS = 400;
const MAX_REMOTE_CONVERSATIONS = 60;
const MAX_REMOTE_RUNS = 40;
const MAX_REMOTE_EXECUTIONS = 12;
const MAX_REMOTE_WORKFLOWS = 20;
const MAX_REMOTE_EXECUTION_EVENTS = 40;

/** Connectors Honeycomb cannot drive unattended, so the phone must not pretend to. */
const MANUAL_ONLY: Record<string, string> = {
  freebuff: "Freebuff needs a manual handoff in a desktop terminal.",
  freecode: "Freecode needs a manual handoff in a desktop terminal.",
  "windows-copilot": "Microsoft Copilot for Windows is driven through the desktop app.",
  "copilot-web": "Copilot Web needs a sign-in window on the PC.",
};

/** The worktree fields a phone is shown; no path is included. */
export interface RemoteWorktreeSource {
  id: string;
  repository: string;
  branch: string;
  state: string;
  baseCommit: string;
  path: string;
  createdAt: string;
}

export interface RemoteMapperInput {
  projects: readonly { name: string; path: string }[];
  connectors: readonly Connector[];
  runs: readonly Run[];
  worktrees: readonly RemoteWorktreeSource[];
  graphs: readonly StoredGraph<GraphDefinition>[];
  executions: readonly GraphExecution[];
  workflows: readonly WorkflowRun[];
  hostBusy: boolean;
}

function truncate(text: string, limit: number) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function remoteProjectId(path: string) {
  return projectIdForPath(path);
}

/**
 * One place that turns desktop state into phone state. Every field here is
 * deliberately chosen: no absolute paths, no provider secrets, no internal
 * execution ids beyond what a phone must name to act.
 */
export function createRemoteMapper() {
  const projectIds = new Map<string, string>();
  const projectPaths = new Map<string, string>();

  function idForPath(path: string | undefined) {
    if (!path) return undefined;
    const known = projectIds.get(path);
    if (known) return known;
    const id = remoteProjectId(path);
    projectIds.set(path, id);
    projectPaths.set(id, path);
    return id;
  }

  function pathForId(id: string | undefined) {
    return id === undefined ? undefined : projectPaths.get(id);
  }

  function projects(input: RemoteMapperInput): RemoteProject[] {
    return input.projects.map((project) => ({
      id: idForPath(project.path)!,
      name: project.name,
      runs: input.runs.filter((run) => run.folder?.path === project.path).length,
    }));
  }

  function connectors(input: RemoteMapperInput): RemoteConnector[] {
    return input.connectors.map((connector) => {
      const manual = MANUAL_ONLY[connector.id];
      const detected = connector.status === "detected";
      return {
        id: connector.id,
        name: connector.name,
        status: connector.status,
        ...(connector.detail ? { detail: connector.detail } : {}),
        remote: detected && !manual,
        ...(manual ? { reason: manual } : detected ? {} : { reason: connector.detail || `${connector.name} was not found on this PC.` }),
        edit: supportsWorktreeEditing(connector.id),
      };
    });
  }

  function runSummary(run: Run): RemoteRunSummary {
    return {
      id: run.id,
      ...(idForPath(run.folder?.path) ? { projectId: idForPath(run.folder?.path)! } : {}),
      conversationId: conversationId(run),
      turnIndex: run.turnIndex ?? 0,
      mode: runMode(run),
      providerId: run.providerId,
      providerName: run.providerName,
      ...(run.model || run.modelOverride ? { model: run.modelOverride || run.model } : {}),
      edit: run.edit === true,
      status: run.status,
      prompt: truncate(run.prompt, 4_000),
      startedAt: run.startedAt,
      ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
      ...(run.worktree ? { worktreeId: run.worktree.id } : {}),
      revision: run.revision,
    };
  }

  function runEvents(run: Run): { events: RemoteRunEvent[]; truncated: boolean } {
    const source = run.events.length > MAX_REMOTE_EVENTS ? run.events.slice(-MAX_REMOTE_EVENTS) : run.events;
    return {
      truncated: source.length < run.events.length,
      events: source.map((event): RemoteRunEvent => {
        const base = { sequence: event.sequence, at: event.at, type: event.type, text: "" } as RemoteRunEvent;
        if (event.type === "usage") {
          return {
            ...base,
            usage: {
              ...(event.inputTokens === undefined ? {} : { inputTokens: event.inputTokens }),
              ...(event.outputTokens === undefined ? {} : { outputTokens: event.outputTokens }),
              ...(event.cachedTokens === undefined ? {} : { cachedTokens: event.cachedTokens }),
              ...(event.costUsd === undefined ? {} : { costUsd: event.costUsd }),
            },
          };
        }
        if (event.type === "test_result") return { ...base, text: event.text, passed: event.passed };
        return { ...base, text: event.text };
      }),
    };
  }

  function runDetail(run: Run): RemoteRunDetail {
    const { events, truncated } = runEvents(run);
    return { ...runSummary(run), events, eventsTruncated: truncated, usage: runDetailUsage(run) };
  }

  function runDetailUsage(run: Run): RemoteRunDetail["usage"] {
    const usage = run.usage ?? {};
    if (!Object.keys(usage).length) return undefined;
    return {
      ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
      ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
      ...(usage.cachedTokens === undefined ? {} : { cachedTokens: usage.cachedTokens }),
      ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
    };
  }

  function conversations(runs: readonly Run[]): RemoteConversationSummary[] {
    const byId = new Map<string, Run[]>();
    for (const run of runs) {
      const id = conversationId(run);
      const list = byId.get(id);
      if (list) list.push(run);
      else byId.set(id, [run]);
    }
    return [...byId.entries()]
      .map(([id, turns]) => {
        const sorted = [...turns].sort((a, b) => (a.turnIndex ?? 0) - (b.turnIndex ?? 0));
        const first = sorted[0]!;
        const last = sorted.at(-1)!;
        return {
          id,
          ...(idForPath(first.folder?.path) ? { projectId: idForPath(first.folder?.path)! } : {}),
          mode: runMode(first),
          title: truncate(first.prompt.split("\n")[0] || first.prompt || "Untitled chat", 140),
          providerId: first.providerId as ProviderId,
          providerName: first.providerName,
          status: last.status,
          turns: sorted.length,
          startedAt: first.startedAt,
          updatedAt: last.finishedAt ?? last.startedAt,
          ...(sorted.find((turn) => turn.worktree)?.worktree?.id ? { worktreeId: sorted.find((turn) => turn.worktree)!.worktree!.id } : {}),
        } satisfies RemoteConversationSummary;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_REMOTE_CONVERSATIONS);
  }

  function worktrees(input: RemoteMapperInput, diffs: ReadonlyMap<string, RunDiff | undefined>): RemoteWorktree[] {
    const states: ReadonlyArray<RemoteWorktree["state"]> = ["active", "kept", "applied", "discarded"];
    const list: RemoteWorktree[] = [];
    for (const record of input.worktrees) {
      if (record.state === "discarded") continue;
      const projectId = idForPath(record.repository);
      if (!projectId) continue;
      const state = states.find((value) => value === record.state);
      if (!state) continue;
      list.push({
        id: record.id,
        projectId,
        branch: record.branch,
        state,
        baseCommit: record.baseCommit,
        changedFiles: diffs.get(record.id)?.files.length ?? 0,
        reviewReady: state === "active" || state === "kept",
      });
    }
    return list;
  }

  function review(files: readonly DiffFile[], patch: string, truncated: boolean, base: {
    worktreeId: string; token: string; branch: string; targetCommit: string;
  }): RemoteReview {
    return {
      worktreeId: base.worktreeId,
      token: base.token,
      branch: base.branch,
      targetCommit: base.targetCommit,
      patch,
      truncated,
      files: files.slice(0, 100).map((file) => ({
        path: file.path,
        status: file.status,
        patch: file.patch,
        ...(file.truncated ? { truncated: true } : {}),
      })),
    };
  }

  function graphs(stored: readonly StoredGraph<GraphDefinition>[]): RemoteGraphSummary[] {
    return stored.map((graph) => ({
      id: graph.data.id,
      name: graph.data.name,
      description: truncate(graph.data.description, 300),
      agents: graph.data.agents.length,
      // A projected legacy workflow keeps its behaviour in the existing runner.
      editable: !graph.data.legacy,
    }));
  }

  function executions(list: readonly GraphExecution[], projectId: string | undefined): RemoteExecution[] {
    return list
      .filter((execution) => projectId === undefined || (execution.folder && idForPath(execution.folder.path) === projectId))
      .slice(0, MAX_REMOTE_EXECUTIONS)
      .map((execution) => ({
        id: execution.id,
        graphId: execution.graphId,
        name: execution.definition.name,
        ...(execution.folder ? { projectId: idForPath(execution.folder.path)! } : {}),
        status: execution.status,
        startedAt: execution.startedAt,
        ...(execution.finishedAt ? { finishedAt: execution.finishedAt } : {}),
        revision: execution.revision,
        agents: execution.agents.map((agent): RemoteExecutionAgent => {
          const configured = execution.definition.agents.find((entry) => entry.id === agent.configId);
          return {
            id: agent.id,
            name: configured?.name ?? agent.configId,
            status: agent.status,
            ...(agent.task ? { task: truncate(agent.task, 2_000) } : {}),
            ...(agent.result ? { result: truncate(agent.result, 2_000) } : {}),
            ...(agent.error ? { error: truncate(agent.error, 1_000) } : {}),
            dependsOn: execution.definition.edges
              .filter((edge) => edge.kind === "dependency" && edge.to === agent.configId)
              .map((edge) => execution.definition.agents.find((entry) => entry.id === edge.from)?.name ?? edge.from),
          };
        }),
        approvals: execution.approvals
          .filter((approval) => approval.status === "pending")
          .map((approval) => ({
            id: approval.id,
            from: execution.definition.agents.find((entry) => entry.id === approval.from)?.name ?? approval.from,
            to: execution.definition.agents.find((entry) => entry.id === approval.to)?.name ?? approval.to,
            task: truncate(approval.task, 2_000),
            createdAt: approval.createdAt,
          })),
        events: execution.events.slice(-MAX_REMOTE_EXECUTION_EVENTS).map((event) => ({
          at: event.at, type: event.type, text: truncate(event.text, 600),
        })),
      }));
  }

  function workflows(list: readonly WorkflowRun[], projectId: string | undefined): RemoteWorkflowSummary[] {
    return list
      .filter((run) => projectId === undefined || (run.folder && idForPath(run.folder.path) === projectId))
      .slice(0, MAX_REMOTE_WORKFLOWS)
      .map((run) => {
        const pending = run.smart?.pending;
        return {
          id: run.id,
          name: run.workflowName,
          ...(run.folder ? { projectId: idForPath(run.folder.path)! } : {}),
          status: run.status,
          startedAt: run.startedAt,
          ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
          revision: run.revision,
          smart: Boolean(run.smart),
          ...(pending ? {
            waiting: {
              kind: pending.kind,
              ...(pending.kind === "question" ? { question: truncate(pending.question, 1_000) } : {}),
            },
          } : {}),
          steps: run.steps.map((step) => {
            const definition = run.definition.steps.find((entry) => entry.id === step.stepId);
            return {
              id: step.stepId,
              title: definition?.title ?? step.stepId,
              status: step.status,
              ...(step.detail ? { detail: truncate(step.detail, 400) } : {}),
            };
          }),
          ...(run.smart?.reply ? { reply: truncate(run.smart.reply, 8_000) } : {}),
        };
      });
  }

  function capabilities(unavailable: RemoteCapabilities["unavailable"]): RemoteCapabilities {
    return {
      commands: Object.keys(REMOTE_COMMAND_TIER) as RemoteCommandName[],
      tiers: ["view", "operate", "review"],
      unavailable,
    };
  }

  return {
    idForPath,
    pathForId,
    projects,
    connectors,
    runSummary,
    runDetail,
    conversations,
    worktrees,
    review,
    graphs,
    executions,
    workflows,
    capabilities,
    /** The authorized slice of desktop state for one device. */
    snapshot(input: RemoteMapperInput, options: {
      device: RemoteDeviceSummary;
      computerId: string;
      computerName: string;
      serverEpoch: string;
      watermark: number;
      projectIds: readonly string[];
      unavailable: RemoteCapabilities["unavailable"];
      diffs: ReadonlyMap<string, RunDiff | undefined>;
    }): RemoteSnapshot {
      const granted = new Set(options.projectIds);
      const visibleRun = (run: Run) => {
        const project = idForPath(run.folder?.path);
        // Chat turns belong to no project; they are visible only with a project grant
        // and are labelled as project-free.
        return project === undefined ? options.projectIds.length > 0 : granted.has(project);
      };
      const runs = input.runs.filter(visibleRun);
      return {
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        computerId: options.computerId,
        computerName: options.computerName,
        serverEpoch: options.serverEpoch,
        watermark: options.watermark,
        device: options.device,
        projects: projects(input).filter((project) => granted.has(project.id)),
        connectors: connectors(input),
        conversations: conversations(runs),
        runs: runs.slice(0, MAX_REMOTE_RUNS).map(runSummary),
        worktrees: worktrees(input, options.diffs).filter((record) => granted.has(record.projectId)),
        graphs: graphs(input.graphs),
        executions: executions(input.executions, undefined).filter((execution) => execution.projectId === undefined || granted.has(execution.projectId)),
        workflows: workflows(input.workflows, undefined).filter((run) => run.projectId === undefined || granted.has(run.projectId)),
        hostBusy: input.hostBusy,
        capabilities: capabilities(options.unavailable),
      };
    },
  };
}
