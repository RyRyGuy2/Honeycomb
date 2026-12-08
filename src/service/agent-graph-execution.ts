import { randomUUID } from "node:crypto";
import {
  GRAPH_VERSION, MAX_GRAPH_CONTEXT, MAX_GRAPH_EXECUTION_EVENTS, MAX_GRAPH_EXECUTION_MESSAGES, MAX_GRAPH_EXECUTION_TASKS,
  MAX_GRAPH_MESSAGE, MAX_GRAPH_TASK, addGraphUsage, graphExecutableIssues, graphTaskPrompt, isGraphId,
  validateGraph, validateGraphExecution,
} from "../shared/agent-graph.js";
import type {
  GraphAgent, GraphApproval, GraphAttempt, GraphDefinition, GraphEdge, GraphExecution, GraphExecutionAgent,
  GraphExecutionEvent, GraphMessage, StartGraphExecutionRequest, StoredGraph,
} from "../shared/agent-graph.js";
import type { ProjectFolder, Run, RunUsage, RunWorktree } from "../shared/contracts.js";
import { asRecord } from "../shared/records.js";
import { addRunUsage, boundedText, runSummary } from "../shared/workflows.js";

/** The narrow run-service surface the coordinator needs. */
export interface GraphRunService {
  schedule(folder: ProjectFolder | undefined, request: unknown, signal?: AbortSignal): Promise<string>;
  stop(runId: string): void;
  runById(runId: string): Run | undefined;
  waitForRun(runId: string): Promise<Run>;
}

/** The part of the worktree manager a graph execution needs for its one shared worktree. */
export interface GraphWorktreeService {
  create(repository: string): Promise<RunWorktree>;
}

export interface GraphExecutionStore {
  readGraph(id: string): Promise<StoredGraph<GraphDefinition> | undefined>;
  saveExecution(value: unknown): Promise<StoredGraph<GraphExecution>>;
  /** Removes one recorded execution. The worktree it used is never deleted here. */
  removeExecution?(id: string): Promise<boolean>;
}

interface ActiveExecution {
  controllers: Map<string, AbortController>;
  tasks: Set<Promise<void>>;
}

const TERMINAL: readonly GraphExecution["status"][] = ["completed", "failed", "cancelled", "interrupted"];
const ACTIVE_AGENT: readonly GraphExecutionAgent["status"][] = ["queued", "running", "waiting"];

function now() {
  return new Date().toISOString();
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function executionId() {
  return `graph-run-${randomUUID()}`;
}

function idFor(prefix: string) {
  return `${prefix}-${randomUUID()}`;
}

function isTerminal(execution: GraphExecution) {
  return TERMINAL.includes(execution.status);
}

function configOf(execution: GraphExecution, key: string): GraphExecutionAgent | undefined {
  return execution.agents.find((agent) => agent.configId === key || agent.id === key);
}

function definitionOf(execution: GraphExecution, key: string): GraphAgent | undefined {
  const instance = configOf(execution, key);
  return instance ? execution.definition.agents.find((agent) => agent.id === instance.configId) : undefined;
}

function dependencyEdges(execution: GraphExecution, targetConfigId: string) {
  return execution.definition.edges.filter((edge) => edge.kind === "dependency" && edge.to === targetConfigId);
}

function agentName(execution: GraphExecution, key: string) {
  return definitionOf(execution, key)?.name ?? key;
}

/** Validate a task map and refuse requests that would wait forever on an untasked dependency. */
export function validateGraphTasks(definition: GraphDefinition, value: unknown): Record<string, string> {
  const raw = asRecord(value);
  if (!raw) throw new Error("Choose a task for at least one agent.");
  const tasks: Record<string, string> = {};
  let count = 0;
  for (const [key, task] of Object.entries(raw)) {
    if (++count > definition.agents.length) throw new Error("Too many agent tasks.");
    if (!definition.agents.some((agent) => agent.id === key)) throw new Error("A task references an unknown agent.");
    if (typeof task !== "string" || !task.trim() || task.length > MAX_GRAPH_TASK || task.includes("\0")) {
      throw new Error(`Each task must be 1 to ${MAX_GRAPH_TASK.toLocaleString("en-US")} characters.`);
    }
    tasks[key] = task.trim();
  }
  if (!Object.keys(tasks).length) throw new Error("Choose a task for at least one agent.");
  const required = new Set(Object.keys(tasks));
  function requireSource(target: string) {
    for (const edge of definition.edges) {
      if (edge.kind !== "dependency" || edge.to !== target) continue;
      if (!required.has(edge.from)) {
        throw new Error(`${definition.agents.find((agent) => agent.id === edge.from)?.name ?? edge.from} needs a task because ${definition.agents.find((agent) => agent.id === target)?.name ?? target} depends on it.`);
      }
      requireSource(edge.from);
    }
  }
  for (const target of [...required]) requireSource(target);
  return tasks;
}

/**
 * Coordinates graph tasks through the shared run service. A box is a Honeycomb
 * session, not a provider process; every attempt is a normal run.
 */
export function createAgentGraphExecutions(options: {
  runs: GraphRunService;
  graphs: GraphExecutionStore;
  /** When present, a graph's Code agents share one worktree instead of creating their own. */
  worktrees?: GraphWorktreeService;
  publish?: (execution: GraphExecution) => void;
  save?: (execution: GraphExecution) => void | Promise<void>;
  currentFolder?: () => ProjectFolder | undefined;
}) {
  const history: GraphExecution[] = [];
  const active = new Map<string, ActiveExecution>();
  const saving = new Map<string, Promise<void>>();
  const scheduling = new Set<string>();

  function find(executionIdValue: string) {
    return history.find((execution) => execution.id === executionIdValue);
  }

  function requireExecution(value: unknown) {
    const raw = asRecord(value);
    const id = raw?.executionId;
    if (typeof id !== "string") throw new Error("Invalid graph execution.");
    const execution = find(id);
    if (!execution) throw new Error("This graph execution is no longer recorded.");
    return execution;
  }

  function persist(execution: GraphExecution) {
    if (!options.save) return Promise.resolve();
    // Each write gets its own revision snapshot; the live object keeps advancing.
    const snapshot = clone(execution);
    const previous = saving.get(execution.id) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        await options.save!(snapshot);
      } catch (error) {
        execution.error = `Could not save this graph execution: ${message(error)}`;
      }
    });
    saving.set(execution.id, next);
    return next;
  }

  function record(execution: GraphExecution, type: GraphExecutionEvent["type"], text: string,
    extra: { agentId?: string; runId?: string; messageId?: string } = {}) {
    execution.revision++;
    execution.events.push({
      id: idFor("event"), revision: execution.revision, at: now(), type, text: boundedText(text, 2_000), ...extra,
    });
    if (execution.events.length > MAX_GRAPH_EXECUTION_EVENTS) {
      execution.events.splice(0, execution.events.length - MAX_GRAPH_EXECUTION_EVENTS);
    }
    options.publish?.(execution);
    void persist(execution);
  }

  function totalAttempts(execution: GraphExecution) {
    return execution.agents.reduce((total, agent) => total + agent.attempts.length, 0);
  }

  function inFlight(execution: GraphExecution) {
    return execution.agents.filter((agent) => agent.status === "queued" || agent.status === "running");
  }

  function blockDependents(execution: GraphExecution, sourceConfigId: string, reason: string) {
    for (const edge of dependencyEdges(execution, "").filter((edge) => edge.from === sourceConfigId)) {
      const target = configOf(execution, edge.to);
      if (!target || target.status !== "pending" || !target.task) continue;
      target.status = "blocked";
      target.error = `Blocked because ${agentName(execution, sourceConfigId)} ${reason}. Retry or skip it.`;
      target.finishedAt = now();
      record(execution, "agent", target.error, { agentId: target.id });
    }
  }

  function settle(execution: GraphExecution) {
    if (isTerminal(execution)) return;
    const running = inFlight(execution).length;
    const pendingApprovals = execution.approvals.filter((approval) => approval.status === "pending").length;
    const started = execution.agents.filter((agent) => agent.attempts.length > 0);
    if (execution.status === "stopping") return;
    if (running) {
      execution.status = execution.agents.some((agent) => agent.status === "running") ? "running" : "queued";
      return;
    }
    if (pendingApprovals) {
      execution.status = "waiting";
      return;
    }
    const waitingForTask = execution.agents.some((agent) => agent.status === "pending" && agent.task);
    if (waitingForTask) {
      execution.status = "running";
      return;
    }
    if (!started.length) {
      execution.status = "waiting";
      return;
    }
    // A delegation target without a task is a manual action the user can still
    // take, so keep the execution open until they delegate, skip, or stop it.
    const awaitingDelegation = execution.agents.some((agent) => agent.status === "pending" && !agent.task &&
      execution.definition.edges.some((edge) => edge.kind === "delegation" && edge.to === agent.configId));
    if (started.some((agent) => agent.status === "failed" || agent.status === "blocked")) {
      execution.status = "failed";
      execution.error ??= "One or more agents failed or were blocked.";
    } else if (started.some((agent) => agent.status === "cancelled")) {
      execution.status = "cancelled";
    } else if (awaitingDelegation) {
      execution.status = "waiting";
      return;
    } else if (started.every((agent) => agent.status === "completed" || agent.status === "skipped")) {
      execution.status = "completed";
    } else {
      execution.status = "waiting";
      return;
    }
    execution.finishedAt = now();
    record(execution, "execution", `Graph ${execution.status}.`);
  }

  function queuedMessages(execution: GraphExecution, agent: GraphExecutionAgent, kind?: GraphMessage["kind"]) {
    return execution.messages.filter((entry) => entry.to === agent.configId && entry.status === "queued" &&
      (kind ? entry.kind === kind : true));
  }

  function markDelivered(execution: GraphExecution, agent: GraphExecutionAgent, runId: string) {
    for (const entry of queuedMessages(execution, agent)) {
      entry.status = "delivered";
      entry.deliveredAt = now();
      entry.runId = runId;
    }
  }

  function addMessage(execution: GraphExecution, kind: GraphMessage["kind"], to: string, text: string, from?: string) {
    if (execution.messages.length >= MAX_GRAPH_EXECUTION_MESSAGES) {
      throw new Error(`This graph has reached its ${MAX_GRAPH_EXECUTION_MESSAGES}-message limit.`);
    }
    if (execution.messages.length >= execution.definition.policies.maxMessages) {
      throw new Error(`This graph has reached its ${execution.definition.policies.maxMessages}-message limit.`);
    }
    const entry: GraphMessage = {
      id: idFor("message"), kind, ...(from ? { from } : {}), to, text: boundedText(text, MAX_GRAPH_MESSAGE),
      createdAt: now(), status: "queued", ...(text.length > MAX_GRAPH_MESSAGE ? { truncated: true } : {}),
    };
    execution.messages.push(entry);
    record(execution, "message", `${from ? agentName(execution, from) + " → " : ""}${agentName(execution, to)}: ${entry.text}`,
      { messageId: entry.id, ...(from ? { agentId: from } : {}) });
    return entry;
  }

  /**
   * One worktree per execution, so every Code agent sees the same files and one review
   * applies them. Without it each editing run creates its own worktree, as a chat does.
   */
  async function createSharedWorktree(definition: GraphDefinition, folder: ProjectFolder | undefined) {
    if (!options.worktrees || !folder) return undefined;
    if (!definition.agents.some((agent) => agent.mode === "code" && agent.edit)) return undefined;
    return options.worktrees.create(folder.path);
  }

  function dispatch(execution: GraphExecution, agent: GraphExecutionAgent) {
    if (execution.status === "stopping" || isTerminal(execution)) return;
    const definition = execution.definition.agents.find((entry) => entry.id === agent.configId);
    if (!definition || !agent.task) return;
    const task = agent.task;
    if (totalAttempts(execution) >= execution.definition.policies.maxTasks) {
      agent.status = "failed";
      agent.error = `The graph reached its ${execution.definition.policies.maxTasks}-task limit.`;
      agent.finishedAt = now();
      record(execution, "error", agent.error, { agentId: agent.id });
      return;
    }
    const attempt: GraphAttempt = { id: idFor("attempt"), task, status: "queued" };
    agent.attempts.push(attempt);
    agent.task = undefined;
    agent.status = "queued";
    agent.error = undefined;
    agent.startedAt ??= now();
    record(execution, "task", `Queued ${definition.name} for ${agentName(execution, agent.configId)}.`, { agentId: agent.id });
    const controller = new AbortController();
    const state = active.get(execution.id);
    state?.controllers.set(agent.id, controller);
    let promise: Promise<void> | undefined;
    promise = (async () => {
      try {
        const pending = queuedMessages(execution, agent);
        const prompt = graphTaskPrompt(definition, task, undefined, pending.map((entry) => entry.text));
        const conversationId = agent.conversationId;
        const runId = await options.runs.schedule(execution.folder, {
          providerId: definition.providerId,
          prompt,
          mode: definition.mode,
          effort: definition.effort,
          modelOverride: definition.model,
          timeoutMs: definition.timeoutMs,
          ...(definition.edit ? { edit: true } : {}),
          ...(execution.worktree && definition.mode === "code" ? { worktreeId: execution.worktree.id } : {}),
          ...(conversationId ? { conversationId } : {}),
          graphExecutionId: execution.id,
          graphAgentId: agent.configId,
        }, controller.signal);
        attempt.runId = runId;
        attempt.status = "running";
        attempt.startedAt = now();
        agent.currentRunId = runId;
        agent.status = "running";
        markDelivered(execution, agent, runId);
        record(execution, "agent", `${definition.name} started.`, { agentId: agent.id, runId });
        settle(execution);
        const completed = await options.runs.waitForRun(runId);
        finishAttempt(execution, agent, attempt, completed);
      } catch (error) {
        attempt.finishedAt = now();
        if (execution.status === "stopping" || controller.signal.aborted) {
          attempt.status = "cancelled";
          agent.status = "cancelled";
        } else {
          attempt.status = "failed";
          attempt.error = message(error);
          agent.status = "failed";
          agent.error = message(error);
          record(execution, "error", `${definition.name}: ${agent.error}`, { agentId: agent.id, ...(attempt.runId ? { runId: attempt.runId } : {}) });
          blockDependents(execution, agent.configId, "could not start");
        }
      } finally {
        active.get(execution.id)?.controllers.delete(agent.id);
        if (promise) active.get(execution.id)?.tasks.delete(promise);
        scheduleReady(execution);
      }
    })();
    if (promise) active.get(execution.id)?.tasks.add(promise);
  }

  function finishAttempt(execution: GraphExecution, agent: GraphExecutionAgent, attempt: GraphAttempt, run: Run) {
    attempt.finishedAt = now();
    attempt.usage = run.usage;
    execution.usage = addGraphUsage(execution.usage, run);
    agent.currentRunId = undefined;
    // A run that made its own worktree becomes the execution's worktree, so later Code
    // agents reuse it instead of scattering changes across separate branches.
    if (!execution.worktree && run.worktree) {
      execution.worktree = { ...run.worktree };
      void persist(execution);
    }
    agent.conversationId ??= run.conversationId ?? run.id;
    if (run.status === "completed") {
      attempt.status = "completed";
      attempt.result = runSummary(run, 2_000);
      agent.status = "completed";
      agent.result = attempt.result;
      agent.finishedAt = now();
      agent.error = undefined;
      record(execution, "agent", `${agentName(execution, agent.configId)} completed.`, { agentId: agent.id, runId: run.id });
      for (const edge of execution.definition.edges) {
        if (edge.kind !== "result-forwarding" || edge.from !== agent.configId) continue;
        const target = configOf(execution, edge.to);
        if (!target || target.status === "completed" || target.status === "cancelled") continue;
        try {
          addMessage(execution, "result", target.configId, attempt.result, agent.configId);
        } catch (error) {
          target.error = `A result could not be forwarded: ${message(error)}`;
          record(execution, "error", target.error, { agentId: target.id });
        }
      }
      return;
    }
    if (run.status === "cancelled") {
      attempt.status = "cancelled";
      agent.status = "cancelled";
      agent.finishedAt = now();
      record(execution, "agent", `${agentName(execution, agent.configId)} was stopped.`, { agentId: agent.id, runId: run.id });
      blockDependents(execution, agent.configId, "was stopped");
      return;
    }
    attempt.status = "failed";
    attempt.error = runSummary(run, 800) || "The provider did not complete the task.";
    agent.status = "failed";
    agent.error = attempt.error;
    agent.finishedAt = now();
    record(execution, "error", `${agentName(execution, agent.configId)}: ${agent.error}`, { agentId: agent.id, runId: run.id });
    blockDependents(execution, agent.configId, "failed");
  }

  function scheduleReady(execution: GraphExecution) {
    if (isTerminal(execution) || execution.status === "stopping") return;
    if (scheduling.has(execution.id)) return;
    scheduling.add(execution.id);
    try {
      let changed = true;
      while (changed) {
        changed = false;
        for (const agent of execution.agents) {
          if (agent.status !== "pending" || !agent.task) continue;
          const dependencies = dependencyEdges(execution, agent.configId);
          let ready = true;
          for (const edge of dependencies) {
            const source = configOf(execution, edge.from);
            if (!source) {
              ready = false;
              agent.status = "blocked";
              agent.error = `Blocked because ${edge.from} is no longer part of this execution.`;
              agent.finishedAt = now();
              record(execution, "agent", agent.error, { agentId: agent.id });
              changed = true;
              break;
            }
            if (source.status === "completed") continue;
            if (source.status === "failed" || source.status === "cancelled" || source.status === "blocked") {
              ready = false;
              agent.status = "blocked";
              agent.error = `Blocked because ${agentName(execution, edge.from)} did not complete. Retry or skip it.`;
              agent.finishedAt = now();
              record(execution, "agent", agent.error, { agentId: agent.id });
              changed = true;
              break;
            }
            ready = false;
          }
          if (!ready) continue;
          if (inFlight(execution).length >= execution.definition.policies.maxConcurrentAgents) break;
          dispatch(execution, agent);
          changed = true;
        }
      }
      settle(execution);
    } finally {
      scheduling.delete(execution.id);
    }
  }

  function ensureActive(execution: GraphExecution) {
    if (isTerminal(execution) || execution.status === "stopping") throw new Error("This graph execution is not accepting changes.");
    let state = active.get(execution.id);
    if (!state) {
      state = { controllers: new Map(), tasks: new Set() };
      active.set(execution.id, state);
    }
    return state;
  }

  function addApproval(execution: GraphExecution, from: string, to: string, task: string) {
    if (execution.approvals.filter((approval) => approval.status === "pending").length >= 20) {
      throw new Error("Too many delegations are waiting for approval.");
    }
    const approval: GraphApproval = { id: idFor("approval"), from, to, task, createdAt: now(), status: "pending" };
    execution.approvals.push(approval);
    record(execution, "approval", `${agentName(execution, from)} wants to delegate to ${agentName(execution, to)}.`,
      { messageId: approval.id, agentId: from });
    return approval;
  }

  function queueDelegation(execution: GraphExecution, from: string, to: string, task: string) {
    const target = configOf(execution, to);
    if (!target) throw new Error("The target agent is missing.");
    if (target.status === "queued" || target.status === "running") {
      throw new Error(`${agentName(execution, to)} is already running. Wait for it to finish before delegating.`);
    }
    if (target.task) throw new Error(`${agentName(execution, to)} already has a queued task.`);
    target.task = task;
    // A delegation is a new attempt in the same session, even when the target
    // already completed an earlier task.
    target.status = "pending";
    target.finishedAt = undefined;
    target.error = undefined;
    addMessage(execution, "task", target.configId, task, from);
    record(execution, "task", `Delegated a task to ${agentName(execution, to)}.`, { agentId: target.id });
    scheduleReady(execution);
  }

  return {
    history() {
      return history;
    },
    find,
    hasActive() {
      return history.some((execution) => !isTerminal(execution));
    },
    async start(value: unknown) {
      const request = asRecord(value) as Partial<StartGraphExecutionRequest> | undefined;
      if (!request || typeof request.graphId !== "string" || !isGraphId(request.graphId)) throw new Error("Invalid graph.");
      if (typeof request.definitionRevision !== "number" || !Number.isSafeInteger(request.definitionRevision) || request.definitionRevision < 1) {
        throw new Error("Invalid graph revision.");
      }
      const stored = await options.graphs.readGraph(request.graphId);
      if (!stored) throw new Error("This graph is no longer saved.");
      if (stored.revision !== request.definitionRevision) throw new Error("This graph changed. Reload it before running.");
      const definition = validateGraph(stored.data);
      const folder = request.folder ?? options.currentFolder?.();
      const issues = graphExecutableIssues(definition, folder);
      if (issues.length) throw new Error(issues[0]);
      const tasks = validateGraphTasks(definition, request.tasks);
      const worktree = await createSharedWorktree(definition, folder);
      const events: GraphExecutionEvent[] = [{ id: idFor("event"), revision: 1, at: now(), type: "execution",
        text: `Started ${definition.name}.` }];
      if (worktree) events.push({ id: idFor("event"), revision: 2, at: now(), type: "execution",
        text: `Code agents share ${worktree.branch} from ${worktree.baseCommit.slice(0, 10)}. Review and apply the changes in Chats.` });
      const execution: GraphExecution = {
        version: GRAPH_VERSION,
        id: executionId(),
        graphId: definition.id,
        definition: clone(definition),
        definitionRevision: stored.revision,
        ...(folder ? { folder } : {}),
        ...(worktree ? { worktree: { ...worktree } } : {}),
        status: "queued",
        startedAt: now(),
        revision: events.length,
        agents: definition.agents.map((agent, index): GraphExecutionAgent => ({
          id: `instance-${index + 1}`, configId: agent.id, status: "pending",
          ...(tasks[agent.id] ? { task: tasks[agent.id] } : {}), attempts: [],
        })),
        messages: [],
        approvals: [],
        events,
        usage: {},
      };
      history.unshift(execution);
      active.set(execution.id, { controllers: new Map(), tasks: new Set() });
      await persist(execution);
      options.publish?.(execution);
      scheduleReady(execution);
      return execution;
    },
    stop(value: unknown) {
      const execution = requireExecution(value);
      if (isTerminal(execution) || execution.status === "stopping") return;
      execution.status = "stopping";
      record(execution, "execution", "Stopping this graph's owned runs.");
      const state = active.get(execution.id);
      for (const controller of state?.controllers.values() ?? []) controller.abort();
      for (const agent of execution.agents) {
        if (agent.currentRunId) options.runs.stop(agent.currentRunId);
      }
      void (async () => {
        await Promise.allSettled([...(state?.tasks ?? [])]);
        for (const agent of execution.agents) {
          if (agent.status === "queued" || agent.status === "running") {
            agent.status = "cancelled";
            agent.finishedAt = now();
            const attempt = agent.attempts.at(-1);
            if (attempt && (attempt.status === "queued" || attempt.status === "running")) attempt.status = "cancelled";
          }
        }
        execution.status = "cancelled";
        execution.finishedAt = now();
        record(execution, "execution", "Graph stopped.");
        active.delete(execution.id);
      })();
    },
    retry(value: unknown) {
      const raw = asRecord(value);
      const execution = requireExecution(value);
      if (execution.status === "stopping") throw new Error("This graph is stopping.");
      const agent = configOf(execution, typeof raw?.agentId === "string" ? raw.agentId : "");
      if (!agent) throw new Error("Choose an agent to retry.");
      if (!["failed", "blocked", "cancelled", "skipped"].includes(agent.status)) {
        throw new Error("This agent is not waiting for a retry.");
      }
      const last = agent.attempts.at(-1);
      if (!last) throw new Error("This agent has no recorded task to retry.");
      if (totalAttempts(execution) >= execution.definition.policies.maxTasks) {
        throw new Error(`The graph reached its ${execution.definition.policies.maxTasks}-task limit.`);
      }
      agent.status = "pending";
      agent.error = undefined;
      agent.finishedAt = undefined;
      agent.task = last.task;
      execution.status = "running";
      execution.finishedAt = undefined;
      execution.error = undefined;
      record(execution, "task", `Retrying ${agentName(execution, agent.configId)}.`, { agentId: agent.id });
      scheduleReady(execution);
      return execution;
    },
    delegate(value: unknown) {
      const raw = asRecord(value);
      const execution = requireExecution(value);
      ensureActive(execution);
      const from = typeof raw?.from === "string" ? configOf(execution, raw.from) : undefined;
      const to = typeof raw?.to === "string" ? configOf(execution, raw.to) : undefined;
      if (!from || !to) throw new Error("Choose two agents in this graph.");
      const kind = raw?.kind === "communication" ? "communication" : raw?.kind === "delegation" ? "delegation" : undefined;
      if (!kind) throw new Error("Choose delegation or communication.");
      const edge = execution.definition.edges.find((entry) => entry.from === from.configId && entry.to === to.configId && entry.kind === kind);
      if (!edge) throw new Error(`Add a ${kind === "delegation" ? "delegation" : "communication"} relationship from ${agentName(execution, from.configId)} to ${agentName(execution, to.configId)} first.`);
      const text = typeof raw?.task === "string" ? raw.task.trim() : "";
      if (!text || text.length > MAX_GRAPH_TASK || text.includes("\0")) {
        throw new Error(`Enter a task of 1 to ${MAX_GRAPH_TASK.toLocaleString("en-US")} characters.`);
      }
      if (kind === "delegation" && execution.definition.policies.approveDelegations) {
        const approval = addApproval(execution, from.configId, to.configId, text);
        settle(execution);
        return { approval };
      }
      if (kind === "delegation") {
        queueDelegation(execution, from.configId, to.configId, text);
      } else {
        addMessage(execution, "message", to.configId, text, from.configId);
        settle(execution);
      }
      return { execution };
    },
    approve(value: unknown) {
      const raw = asRecord(value);
      const execution = requireExecution(value);
      const approvalId = raw?.approvalId;
      if (typeof approvalId !== "string") throw new Error("Invalid approval.");
      const approval = execution.approvals.find((entry) => entry.id === approvalId);
      if (!approval || approval.status !== "pending") throw new Error("This delegation is no longer waiting for approval.");
      if (raw?.approve !== true) {
        approval.status = "rejected";
        approval.decidedAt = now();
        record(execution, "approval", `Rejected delegation from ${agentName(execution, approval.from)}.`, { messageId: approval.id });
        settle(execution);
        return execution;
      }
      approval.status = "approved";
      approval.decidedAt = now();
      queueDelegation(execution, approval.from, approval.to, approval.task);
      record(execution, "approval", `Approved delegation to ${agentName(execution, approval.to)}.`, { messageId: approval.id });
      return execution;
    },
    addAgent(value: unknown) {
      const raw = asRecord(value);
      const execution = requireExecution(value);
      ensureActive(execution);
      const candidate = validateGraph({ ...execution.definition, agents: [...execution.definition.agents, raw?.agent] });
      execution.definition = candidate;
      execution.definitionRevision++;
      const agent = candidate.agents.at(-1)!;
      execution.agents.push({ id: `instance-${execution.agents.length + 1}-${randomUUID().slice(0, 8)}`,
        configId: agent.id, status: "pending", attempts: [] });
      record(execution, "change", `Added agent ${agent.name}.`, { agentId: execution.agents.at(-1)!.id });
      return execution;
    },
    updateAgent(value: unknown) {
      const raw = asRecord(value);
      const execution = requireExecution(value);
      ensureActive(execution);
      const instance = configOf(execution, typeof raw?.agentId === "string" ? raw.agentId : "");
      if (!instance) throw new Error("Choose an agent to update.");
      if (instance.status === "queued" || instance.status === "running") throw new Error("Stop this agent before changing its configuration.");
      const replacement = raw?.agent;
      const parsed = validateGraph({ ...execution.definition, agents: execution.definition.agents.map((agent) =>
        agent.id === instance.configId ? replacement : agent) });
      execution.definition = parsed;
      execution.definitionRevision++;
      record(execution, "change", `Updated ${agentName(execution, instance.configId)}.`, { agentId: instance.id });
      return execution;
    },
    removeAgent(value: unknown) {
      const raw = asRecord(value);
      const execution = requireExecution(value);
      ensureActive(execution);
      const instance = configOf(execution, typeof raw?.agentId === "string" ? raw.agentId : "");
      if (!instance) throw new Error("Choose an agent to remove.");
      if (instance.status === "queued" || instance.status === "running") throw new Error("Stop this agent before removing it from the graph.");
      const candidate = validateGraph({ ...execution.definition,
        agents: execution.definition.agents.filter((agent) => agent.id !== instance.configId),
        edges: execution.definition.edges.filter((edge) => edge.from !== instance.configId && edge.to !== instance.configId) });
      execution.definition = candidate;
      execution.definitionRevision++;
      execution.agents = execution.agents.filter((agent) => agent.id !== instance.id);
      record(execution, "change", `Removed ${agentName(execution, instance.configId)}.`, { agentId: instance.id });
      settle(execution);
      return execution;
    },
    addEdge(value: unknown) {
      const raw = asRecord(value);
      const execution = requireExecution(value);
      ensureActive(execution);
      const candidate = validateGraph({ ...execution.definition, edges: [...execution.definition.edges, raw?.edge] });
      execution.definition = candidate;
      execution.definitionRevision++;
      record(execution, "change", "Added a relationship.", {});
      scheduleReady(execution);
      return execution;
    },
    removeEdge(value: unknown) {
      const raw = asRecord(value);
      const execution = requireExecution(value);
      ensureActive(execution);
      const edgeId = raw?.edgeId;
      if (typeof edgeId !== "string") throw new Error("Invalid relationship.");
      const edge = execution.definition.edges.find((entry) => entry.id === edgeId);
      if (!edge) throw new Error("This relationship is no longer part of the execution.");
      const candidate = validateGraph({ ...execution.definition,
        edges: execution.definition.edges.filter((entry) => entry.id !== edgeId) });
      execution.definition = candidate;
      execution.definitionRevision++;
      record(execution, "change", "Removed a relationship. Delivered messages were kept.", {});
      scheduleReady(execution);
      return execution;
    },
    restore(saved: readonly unknown[]) {
      for (const value of saved) {
        let execution: GraphExecution;
        try {
          execution = validateGraphExecution(value);
        } catch {
          continue;
        }
        if (!isTerminal(execution)) {
          execution.status = "interrupted";
          execution.finishedAt = now();
          execution.error ??= "Honeycomb closed before this graph finished. Review the recorded attempts before retrying.";
          for (const agent of execution.agents) {
            if (agent.status === "queued" || agent.status === "running") agent.status = "cancelled";
            const attempt = agent.attempts.at(-1);
            if (attempt && (attempt.status === "queued" || attempt.status === "running")) attempt.status = "cancelled";
          }
          execution.revision++;
          execution.events.push({ id: idFor("event"), revision: execution.revision, at: now(), type: "execution",
            text: "Marked interrupted after Honeycomb closed." });
          if (execution.events.length > MAX_GRAPH_EXECUTION_EVENTS) {
            execution.events.splice(0, execution.events.length - MAX_GRAPH_EXECUTION_EVENTS);
          }
          void persist(execution);
        }
        history.push(execution);
      }
      history.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    },
    async shutdown() {
      await Promise.allSettled(history.filter((execution) => !isTerminal(execution)).map((execution) =>
        new Promise<void>((resolve) => {
          const state = active.get(execution.id);
          for (const controller of state?.controllers.values() ?? []) controller.abort();
          for (const agent of execution.agents) if (agent.currentRunId) options.runs.stop(agent.currentRunId);
          void Promise.allSettled([...(state?.tasks ?? [])]).then(() => {
            if (!isTerminal(execution)) {
              execution.status = "interrupted";
              execution.finishedAt = now();
              execution.error = "Honeycomb closed before this graph finished.";
              execution.revision++;
            }
            resolve();
          });
        })));
      await Promise.allSettled([...saving.values()]);
    },
    /** Removes one finished run record. It never stops work or deletes a worktree. */
    async removeExecution(value: unknown) {
      const execution = requireExecution(value);
      if (!isTerminal(execution)) throw new Error("Stop this graph before deleting its saved run.");
      if (options.graphs.removeExecution) await options.graphs.removeExecution(execution.id);
      const index = history.indexOf(execution);
      if (index >= 0) history.splice(index, 1);
      active.delete(execution.id);
      return true;
    },
    /** Exposed for tests and diagnostics. */
    addRunUsage(previous: RunUsage | undefined, run: Run) {
      return addRunUsage(previous, run.usage);
    },
  };
}
