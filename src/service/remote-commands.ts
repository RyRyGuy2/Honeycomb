import type { GraphDefinition, GraphExecution, StoredGraph } from "../shared/agent-graph.js";
import type { ProjectFolder, Run, RunDiff, RunWorktree, SmartRunRequest, WorkflowRun } from "../shared/contracts.js";
import { buildContinuationPacket, continuationSource } from "../shared/continuation.js";
import { isCliProvider, supportsWorktreeEditing } from "../shared/editing.js";
import type { RemoteCommandName } from "../shared/remote-contracts.js";
import { REMOTE_COMMAND_TIER, RemoteRequestError } from "../shared/remote-contracts.js";
import { asRecord } from "../shared/records.js";

const MAX_PROMPT = 8_000;
const MAX_MESSAGE = 2_000;
const MAX_MODEL = 200;
const MAX_EFFORT = 40;
const MAX_BRIEF = 4_000;

/**
 * The validated seam between a remote caller and Honeycomb's services.
 *
 * Desktop IPC and the gateway both go through here, but with different trusted
 * contexts: a phone request carries an explicit project, mode, connector and
 * model, so it never depends on the desktop's mutable selection. Anything a
 * phone cannot legitimately know (internal graph ids, filesystem paths, provider
 * secrets) is rejected rather than forwarded.
 */
export interface RemoteCommandContext {
  /** The enrolled project path the device is granted, resolved on this PC. */
  folder: ProjectFolder | undefined;
  /** Resolve an opaque project id to an enrolled project, for commands that name one. */
  projectById: (id: string) => ProjectFolder | undefined;
}

export interface RemoteCommandServices {
  runs: {
    start(folder: ProjectFolder | undefined, request: unknown): string;
    stop(runId: string): void;
    runById(runId: string): Run | undefined;
    /** The turns of one chat, so a continuation packet carries the original goal. */
    conversation(id: string): Run[];
  };
  worktrees: {
    find(id: string): { id: string; branch: string; repository: string; state: string; path: string } | undefined;
    apply(id: string, token: string): Promise<{ status: "stale" | "applied"; branch?: string; commit?: string }>;
    discard(id: string): Promise<boolean>;
    keep(id: string): boolean;
    isChanging(id: string): boolean;
    /** The live diff, so a continuation packet describes the files as they are now. */
    diff(worktree: RunWorktree): Promise<RunDiff>;
  };
  executions: {
    find(id: string): GraphExecution | undefined;
    start(value: unknown): Promise<GraphExecution>;
    stop(value: unknown): void;
    retry(value: unknown): GraphExecution;
    approve(value: unknown): GraphExecution;
    hasActive(): boolean;
  };
  graphs: {
    readGraph(id: string): Promise<StoredGraph<GraphDefinition> | undefined>;
  };
  workflows: {
    find(id: string): WorkflowRun | undefined;
    decide(value: unknown): void;
  };
  smart: {
    find(id: string): WorkflowRun | undefined;
    start(request: SmartRunRequest, folder: ProjectFolder | undefined, context: string, worktrees?: RunWorktree): string;
    message(id: unknown, value: unknown): void;
    answer(id: unknown, value: unknown): Promise<void>;
    resume(id: unknown): void;
    reroute(id: unknown): void;
  };
  workflowBusy(): boolean;
  /** Providers and model selections the PC will actually run. */
  connectors(): Promise<Array<{ id: string; name: string; status: string; detail?: string }>>;
  selectedModel(providerId: string): string;
  /** Map a worktree id back to its project, so grants can be checked. */
  worktreeProject(worktreeId: string): ProjectFolder | undefined;
  runProject(runId: string): ProjectFolder | undefined;
  executionProject(executionId: string): ProjectFolder | undefined;
  workflowProject(runId: string): ProjectFolder | undefined;
  publishWorktreeState(id: string): Promise<void>;
  /** A desktop-visible snapshot of everything the phone is about to change. */
  onWorktreeChanged?(id: string): void;
}

function text(value: unknown, limit: number, label: string, options: { optional?: boolean } = {}) {
  if (value === undefined) {
    if (options.optional) return "";
    throw new RemoteRequestError("invalid_input", `Enter ${label}.`);
  }
  if (typeof value !== "string") throw new RemoteRequestError("invalid_input", `Enter ${label}.`);
  const trimmed = value.trim();
  if (!trimmed) {
    if (options.optional) return "";
    throw new RemoteRequestError("invalid_input", `Enter ${label}.`);
  }
  if (trimmed.length > limit || trimmed.includes("\0")) {
    throw new RemoteRequestError("invalid_input", `Keep ${label} to ${limit.toLocaleString("en-US")} characters.`);
  }
  return trimmed;
}

function identifier(value: unknown, label: string) {
  if (typeof value !== "string" || !value || value.length > 200 || /[\u0000-\u001f]/.test(value)) {
    throw new RemoteRequestError("invalid_input", `Choose ${label}.`);
  }
  return value;
}

/**
 * A phone may not send internal bookkeeping fields. Ignoring them silently would
 * hide a bug; refusing them keeps the boundary honest.
 */
const INTERNAL_FIELDS = ["graphExecutionId", "graphAgentId", "workflowRunId", "folders", "path", "providerEnv", "env"];

function rejectInternalFields(payload: Record<string, unknown>) {
  for (const field of INTERNAL_FIELDS) {
    if (payload[field] !== undefined) {
      throw new RemoteRequestError("invalid_input", `This app sent an internal field (${field}). Update Honeycomb Remote.`);
    }
  }
}

export function createRemoteCommands(services: RemoteCommandServices) {
  function projectFor(projectId: string | undefined, context: RemoteCommandContext) {
    if (projectId === undefined) return context.folder;
    const project = context.projectById(projectId);
    if (!project) throw new RemoteRequestError("not_found", "This project is no longer enrolled on this PC.");
    return project;
  }

  function requireWorktree(id: string, context: RemoteCommandContext) {
    const project = services.worktreeProject(id);
    if (!project) throw new RemoteRequestError("not_found", "This worktree is no longer available.");
    const allowed = context.folder;
    if (allowed && allowed.path !== project.path) {
      throw new RemoteRequestError("no_access", "This worktree belongs to another project.");
    }
    return id;
  }

  /** A phone may only drive a connector this PC actually has installed. */
  async function connector(providerId: unknown) {
    if (!isCliProvider(providerId)) throw new RemoteRequestError("invalid_input", "Choose a connector.");
    const entry = (await services.connectors()).find((candidate) => candidate.id === providerId);
    if (!entry) throw new RemoteRequestError("provider_restricted", "That connector is not available in Honeycomb Remote.");
    if (entry.status !== "detected") {
      throw new RemoteRequestError("provider_restricted", entry.detail || `${entry.name} is not installed on this PC.`);
    }
    return providerId;
  }

  function model(value: unknown) {
    if (value === undefined || value === "") return "";
    if (typeof value !== "string" || value.length > MAX_MODEL || value.includes("\0")) {
      throw new RemoteRequestError("invalid_input", "Choose a model.");
    }
    return value.trim();
  }

  function effort(value: unknown) {
    if (value === undefined || value === "") return "";
    if (typeof value !== "string" || value.length > MAX_EFFORT || value.includes("\0")) {
      throw new RemoteRequestError("invalid_input", "Choose a thinking level.");
    }
    return value.trim();
  }

  /** A resume needs a timed-out turn to point at, and nothing may be running. */
  function ensureIdleForWorkflow() {
    if (services.workflowBusy()) {
      throw new RemoteRequestError("host_busy", "Finish or stop the running workflow on this PC first.", { retryable: true });
    }
  }

  const handlers: Record<RemoteCommandName, (payload: Record<string, unknown>, context: RemoteCommandContext, projectId?: string) => Promise<Record<string, unknown>>> = {
    async startRun(payload, context, projectId) {
      rejectInternalFields(payload);
      ensureIdleForWorkflow();
      const mode = payload.mode === "chat" ? "chat" : "code";
      const project = mode === "code" ? projectFor(projectId, context) : undefined;
      if (mode === "code" && !project) throw new RemoteRequestError("invalid_input", "Choose a project for this Code task.");
      const providerId = await connector(payload.providerId);
      if (payload.edit === true && !supportsWorktreeEditing(providerId)) {
        throw new RemoteRequestError("provider_restricted", "Choose a connector that can edit in a worktree.");
      }
      if (payload.edit === true && mode !== "code") {
        throw new RemoteRequestError("invalid_input", "Switch to Code to edit in a worktree.");
      }
      const prompt = text(payload.prompt, MAX_PROMPT, "a task");
      const conversationId = payload.conversationId === undefined ? undefined : identifier(payload.conversationId, "a chat");
      const runId = services.runs.start(project, {
        providerId, prompt, mode,
        ...(conversationId === undefined ? {} : { conversationId }),
        ...(payload.edit === true ? { edit: true } : {}),
        ...(model(payload.model) ? { model: payload.model } : {}),
        ...(effort(payload.effort) ? { effort: payload.effort } : {}),
      });
      return { runId };
    },
    async continueRun(payload, context, projectId) {
      rejectInternalFields(payload);
      const runId = identifier(payload.runId, "a run");
      const source = services.runs.runById(runId);
      if (!source) throw new RemoteRequestError("not_found", "This run is no longer recorded.");
      if (source.status === "running" || source.status === "stopping") {
        throw new RemoteRequestError("host_busy", "Wait for the run to finish before continuing it.", { retryable: true });
      }
      const reference = source.worktree;
      if (!reference) throw new RemoteRequestError("unsupported_action", "Only a run with a worktree can be continued.");
      requireWorktree(reference.id, context);
      const record = services.worktrees.find(reference.id);
      const project = services.worktreeProject(reference.id) ?? projectFor(projectId, context);
      if (!record || record.state === "discarded" || record.state === "applied") {
        throw new RemoteRequestError("stale_state", "This worktree is no longer available to continue.");
      }
      if (!project) throw new RemoteRequestError("invalid_input", "Choose a project.");
      const providerId = await connector(payload.providerId);
      if (!supportsWorktreeEditing(providerId)) {
        throw new RemoteRequestError("provider_restricted", "Choose Codex, OpenCode, Claude Code or GitHub Copilot CLI to edit in this worktree.");
      }
      // A continuation is a deliberate new turn in the same worktree, with the same
      // bounded task packet the desktop builds: goal, changed files, tests, result.
      const brief = text(payload.brief, MAX_BRIEF, "instructions for the next connector", { optional: true });
      const diff = await services.worktrees.diff({
        id: record.id, branch: record.branch, path: record.path, baseCommit: reference.baseCommit, state: "active",
      }).catch(() => undefined);
      const turns = source.conversationId ? services.runs.conversation(source.conversationId) : [source];
      const goal = turns[0]?.prompt ?? source.prompt;
      const prompt = buildContinuationPacket(continuationSource(diff ? { ...source, diff } : source, goal), {
        brief,
        includeResult: payload.includeResult !== false,
        includeFiles: payload.includeFiles !== false,
        includeTests: payload.includeTests !== false,
      });
      const newRunId = services.runs.start(project, {
        providerId, prompt, mode: "code", edit: true, worktreeId: record.id,
        ...(model(payload.model) ? { modelOverride: payload.model } : {}),
        ...(effort(payload.effort) ? { effort: payload.effort } : {}),
        continuedFrom: { runId: source.id, providerId: source.providerId, providerName: source.providerName, worktreeId: record.id },
      });
      return { runId: newRunId };
    },
    async stopRun(payload) {
      const runId = identifier(payload.runId, "a run");
      const run = services.runs.runById(runId);
      if (!run) throw new RemoteRequestError("not_found", "This run is no longer recorded.");
      if (run.status !== "running" && run.status !== "stopping") {
        // Stopping something already finished is a no-op, not an error.
        return { stopped: false, status: run.status };
      }
      services.runs.stop(runId);
      return { stopped: true, runId };
    },
    async startSmart(payload, context, projectId) {
      rejectInternalFields(payload);
      ensureIdleForWorkflow();
      const access = payload.access;
      if (access !== "chat" && access !== "review" && access !== "edit") {
        throw new RemoteRequestError("invalid_input", "Choose how Smart may use this project.");
      }
      const project = access === "chat" ? undefined : projectFor(projectId, context);
      if (access !== "chat" && !project) throw new RemoteRequestError("invalid_input", "Choose a project for this Smart task.");
      const goal = text(payload.goal, MAX_PROMPT, "a Smart task");
      const orchestrator = asRecord(payload.orchestrator);
      const connectorId = await connector(orchestrator?.connector);
      const task: SmartRunRequest = {
        goal, access,
        orchestrator: {
          connector: connectorId,
          model: model(orchestrator?.model) || services.selectedModel(connectorId),
          effort: effort(orchestrator?.effort),
        },
      };
      const id = services.smart.start(task, project, "[]");
      return { workflowId: id };
    },
    async messageSmart(payload) {
      const runId = identifier(payload.runId, "a workflow");
      if (!services.smart.find(runId)) throw new RemoteRequestError("not_found", "This workflow is no longer recorded.");
      services.smart.message(runId, text(payload.message, MAX_MESSAGE, "a message"));
      return { workflowId: runId };
    },
    async answerSmart(payload) {
      const runId = identifier(payload.runId, "a workflow");
      if (!services.smart.find(runId)) throw new RemoteRequestError("not_found", "This workflow is no longer recorded.");
      await services.smart.answer(runId, text(payload.answer, MAX_MESSAGE, "an answer"));
      return { workflowId: runId };
    },
    async resumeSmart(payload) {
      const runId = identifier(payload.runId, "a workflow");
      if (!services.smart.find(runId)) throw new RemoteRequestError("not_found", "This workflow is no longer recorded.");
      services.smart.resume(runId);
      return { workflowId: runId };
    },
    async rerouteSmart(payload) {
      const runId = identifier(payload.runId, "a workflow");
      if (!services.smart.find(runId)) throw new RemoteRequestError("not_found", "This workflow is no longer recorded.");
      services.smart.reroute(runId);
      return { workflowId: runId };
    },
    async startGraph(payload, context) {
      rejectInternalFields(payload);
      ensureIdleForWorkflow();
      const graphId = identifier(payload.graphId, "a graph");
      const stored = await services.graphs.readGraph(graphId);
      if (!stored) throw new RemoteRequestError("not_found", "This graph is no longer saved.");
      if (payload.definitionRevision !== stored.revision) {
        throw new RemoteRequestError("stale_state", "This graph changed on the PC. Reload it before running.", { currentRevision: stored.revision });
      }
      const tasks = asRecord(payload.tasks);
      if (!tasks) throw new RemoteRequestError("invalid_input", "Choose a task for at least one agent.");
      // The project is resolved here, never taken from the phone.
      const execution = await services.executions.start({
        graphId, definitionRevision: stored.revision, tasks,
        ...(context.folder ? { folder: context.folder } : {}),
      });
      return { executionId: execution.id };
    },
    async stopGraph(payload) {
      const executionId = identifier(payload.executionId, "a graph run");
      const execution = services.executions.find(executionId);
      if (!execution) throw new RemoteRequestError("not_found", "This graph run is no longer recorded.");
      services.executions.stop({ executionId });
      return { executionId };
    },
    async retryGraphAgent(payload) {
      const executionId = identifier(payload.executionId, "a graph run");
      const agentId = identifier(payload.agentId, "an agent");
      if (!services.executions.find(executionId)) throw new RemoteRequestError("not_found", "This graph run is no longer recorded.");
      services.executions.retry({ executionId, agentId });
      return { executionId, agentId };
    },
    async decideGraphApproval(payload) {
      const executionId = identifier(payload.executionId, "a graph run");
      const approvalId = identifier(payload.approvalId, "a delegation");
      if (typeof payload.approve !== "boolean") throw new RemoteRequestError("invalid_input", "Choose approve or reject.");
      if (!services.executions.find(executionId)) throw new RemoteRequestError("not_found", "This graph run is no longer recorded.");
      services.executions.approve({ executionId, approvalId, approve: payload.approve });
      return { executionId, approvalId, approved: payload.approve };
    },
    async decideWorkflowGate(payload) {
      const runId = identifier(payload.runId, "a workflow");
      const decision = payload.decision;
      if (decision !== "approved" && decision !== "rejected") throw new RemoteRequestError("invalid_input", "Choose approve or reject.");
      const workflow = services.workflows.find(runId);
      if (!workflow) throw new RemoteRequestError("not_found", "This workflow is no longer recorded.");
      const feedback = decision === "rejected" ? text(payload.feedback, 2_000, "what should change") : undefined;
      services.workflows.decide({ runId, decision, ...(feedback ? { feedback } : {}) });
      return { runId, decision };
    },
    async keepWorktree(payload, context) {
      const worktreeId = requireWorktree(identifier(payload.worktreeId, "a worktree"), context);
      services.worktrees.keep(worktreeId);
      await services.publishWorktreeState(worktreeId);
      return { worktreeId, state: "kept" };
    },
    async applyWorktree(payload, context) {
      const worktreeId = requireWorktree(identifier(payload.worktreeId, "a worktree"), context);
      const token = payload.token;
      if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) {
        throw new RemoteRequestError("stale_state", "Review the latest changes before applying.");
      }
      if (services.worktrees.isChanging(worktreeId)) {
        throw new RemoteRequestError("host_busy", "Wait for the worktree action to finish.", { retryable: true });
      }
      const result = await services.worktrees.apply(worktreeId, token);
      if (result.status === "stale") {
        // Never apply refreshed content: the phone must look at the new diff.
        throw new RemoteRequestError("stale_state", "The changes or the target branch moved. Review the new diff before applying.");
      }
      await services.publishWorktreeState(worktreeId);
      return { worktreeId, branch: result.branch, commit: result.commit };
    },
    async discardWorktree(payload, context) {
      const worktreeId = requireWorktree(identifier(payload.worktreeId, "a worktree"), context);
      if (services.worktrees.isChanging(worktreeId)) {
        throw new RemoteRequestError("host_busy", "Wait for the worktree action to finish.", { retryable: true });
      }
      await services.worktrees.discard(worktreeId);
      await services.publishWorktreeState(worktreeId);
      return { worktreeId, state: "discarded" };
    },
  };

  return {
    /** Runs one validated command. The caller has already authenticated the device. */
    async run(command: RemoteCommandName, payload: Record<string, unknown>, context: RemoteCommandContext, projectId?: string) {
      const handler = handlers[command];
      if (!handler) throw new RemoteRequestError("unsupported_action", "This version of Honeycomb Remote does not support that action.");
      // Project access is checked from the resolved project, not from the phone's claim.
      if (projectId !== undefined) {
        const project = context.projectById(projectId);
        if (!project) throw new RemoteRequestError("not_found", "This project is no longer enrolled on this PC.");
        if (context.folder && context.folder.path !== project.path) {
          throw new RemoteRequestError("no_access", "This phone is not granted that project.");
        }
      }
      return handler(payload, context, projectId);
    },
    tierFor(command: RemoteCommandName) {
      return REMOTE_COMMAND_TIER[command];
    },
    /** The project a command concerns, so a grant is checked before any side effect. */
    projectFor,
  };
}

export type RemoteCommands = ReturnType<typeof createRemoteCommands>;
