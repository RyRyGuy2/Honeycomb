import type { Connector, HoneycombApi, ProjectFolder } from "../../shared/contracts.js";
import { isCliProvider } from "../../shared/editing.js";
import { GRAPH_VERSION, MAX_GRAPH_AGENTS, graphExecutableIssues, validateGraph } from "../../shared/agent-graph.js";
import type {
  GraphAgent, GraphDefinition, GraphEdge, GraphExecution, GraphExecutionStatus, GraphLayout, GraphPolicy,
} from "../../shared/agent-graph.js";
import { createAgentGraphLayoutPersistence } from "../graph-layout-persistence.js";
import { createSignal } from "../signal.js";
import { createGraphCanvas } from "./canvas.js";

const TERMINAL: readonly GraphExecutionStatus[] = ["completed", "failed", "cancelled", "interrupted"];
export const EDGE_KINDS: ReadonlyArray<readonly [GraphEdge["kind"], string]> = [
  ["delegation", "Delegation"],
  ["dependency", "Dependency"],
  ["result-forwarding", "Result forwarding"],
  ["communication", "Communication"],
];
export const POLICY_LIMITS = {
  maxConcurrentAgents: [1, Number.MAX_SAFE_INTEGER],
  maxTasks: [1, 1000],
  maxMessages: [1, 1000],
} as const;

export interface AgentGraphOptions {
  api: HoneycombApi;
  connectors: () => Connector[];
  folder: () => ProjectFolder | undefined;
  onBack: () => void;
  onSaved: (graphId: string) => void;
  onExecutionStarted: (execution: GraphExecution) => void;
  onDeleted?: (executionId: string) => void;
  onGraphDeleted?: (graphId: string) => void;
  onOpenConversation: (conversationId: string, runId?: string) => void;
}

function randomId(prefix: string) {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function statusLabel(status: string) {
  return ({
    pending: "Not started", queued: "Queued", running: "Running", waiting: "Waiting",
    stopping: "Stopping", completed: "Completed", failed: "Failed", cancelled: "Stopped",
    blocked: "Blocked", skipped: "Skipped", interrupted: "Interrupted",
  } as Record<string, string>)[status] ?? status;
}

export function edgeLabel(kind: GraphEdge["kind"]) {
  return EDGE_KINDS.find(([value]) => value === kind)?.[1] ?? kind;
}

function blankAgent(providerId: GraphAgent["providerId"], index: number): GraphAgent {
  return {
    id: randomId("agent"), name: `Agent ${index}`, providerId, model: "", effort: "",
    instructions: "Describe what this agent should do.", mode: "chat", edit: false, timeoutMs: 300_000,
  };
}

function blankGraph(providerId: GraphAgent["providerId"]): GraphDefinition {
  return {
    version: GRAPH_VERSION, id: randomId("graph"), name: "New agent graph",
    description: "Configure agents and the relationships between them.",
    agents: [blankAgent(providerId, 1)], edges: [],
    policies: { maxConcurrentAgents: 1, maxTasks: 100, maxMessages: 100, approveDelegations: false },
  };
}

export function executionActive(execution: GraphExecution | undefined) {
  return Boolean(execution && !TERMINAL.includes(execution.status));
}

export function runtimeOf(execution: GraphExecution | undefined, configId: string) {
  return execution?.agents.find((agent) => agent.configId === configId);
}

export function definitionAgent(definition: GraphDefinition | undefined, configId: string) {
  return definition?.agents.find((agent) => agent.id === configId);
}

export function runtimeName(execution: GraphExecution | undefined, id: string) {
  const configId = execution?.agents.find((agent) => agent.id === id)?.configId ?? id;
  return definitionAgent(execution?.definition, configId)?.name ?? id;
}

/** Keeps an agent valid when its connector or mode changes: chat agents never edit. */
export function changedAgent(agent: GraphAgent, change: Partial<GraphAgent>): GraphAgent {
  const next = { ...agent, ...change };
  if (change.providerId !== undefined) {
    next.model = "";
    next.effort = "";
    if (!isCliProvider(next.providerId)) next.mode = "chat";
  }
  if (next.mode === "chat") next.edit = false;
  return next;
}

/**
 * State for the one editable canvas used by graph drafts and live executions. Layout changes are
 * always local-safe; definition changes are validated by the main process.
 */
export function createAgentGraphModel(options: AgentGraphOptions) {
  const { api } = options;
  const signal = createSignal();
  const agentEdits = new Map<string, GraphAgent>();
  const undoStack: GraphDefinition[] = [];
  const redoStack: GraphDefinition[] = [];
  let definition: GraphDefinition | undefined;
  let execution: GraphExecution | undefined;
  let graphId: string | undefined;
  let revision = 0;
  let saved = false;
  let savedAgentIds: Set<string> | undefined;
  let layoutPersistence: ReturnType<typeof createAgentGraphLayoutPersistence> | undefined;
  let selected: { kind: "agent" | "edge"; id: string } | undefined;
  /** Set while the record is being replayed instead of shown at its latest revision. */
  let replayRevision: number | undefined;
  let connectionSource: string | undefined;
  let edgeKind: GraphEdge["kind"] = "delegation";
  let inspectorOpen = true;
  let errorMessage = "";
  let noteMessage = "";
  let openFailure = "";
  let saveStatus = "";
  let dirty = false;
  let saving = false;
  let runDialogOpen = false;
  let focusTitle = false;
  /** Typing in one field is a single undo step. */
  let editedFieldKey: string | undefined;

  const canvas = createGraphCanvas({
    onLayoutChange: () => layoutPersistence?.change(snapshot()),
    canAutoFit: () => !dirty,
  });

  function snapshot(): GraphLayout {
    const allowed = savedAgentIds;
    return {
      version: GRAPH_VERSION,
      graphId: graphId ?? definition?.id ?? "draft",
      positions: canvas.positions().filter(({ agentId }) => !allowed || allowed.has(agentId)),
      viewport: canvas.viewport(),
    };
  }

  /** Places the current agents on the canvas and redraws. */
  function render() {
    canvas.setNodes(definition?.agents.map((agent) => agent.id) ?? []);
    signal.changed();
  }

  function editable() {
    return Boolean(definition && !definition.legacy && (!execution || executionActive(execution)));
  }

  function setError(value: string) {
    errorMessage = value;
    if (value) noteMessage = "";
    signal.changed();
  }

  function setNote(value: string) {
    noteMessage = value;
    if (value) errorMessage = "";
    signal.changed();
  }

  function setStatus(value: string) {
    saveStatus = value;
    signal.changed();
  }

  /** Records one undoable change to the draft. */
  function changeDefinition(next: GraphDefinition, fieldKey?: string) {
    if (!definition) return;
    if (!fieldKey || editedFieldKey !== fieldKey) {
      undoStack.push(definition);
      redoStack.length = 0;
    }
    editedFieldKey = fieldKey;
    definition = next;
    dirty = true;
    render();
  }

  function select(next: typeof selected) {
    selected = next;
    if (next) inspectorOpen = true;
    signal.changed();
  }

  function applyExecution(next: GraphExecution) {
    if (!execution || next.id !== execution.id || next.revision < execution.revision) return;
    execution = next;
    definition = next.definition;
    if (selected?.kind === "agent" && !definitionAgent(definition, selected.id)) selected = undefined;
    if (selected?.kind === "edge" && !definition.edges.some((edge) => edge.id === selected?.id)) selected = undefined;
    render();
  }

  async function apiCall(operation: () => Promise<GraphExecution>, note = "") {
    try {
      applyExecution(await operation());
      if (note) setNote(note);
      return true;
    } catch (error) {
      setError(messageOf(error));
      return false;
    }
  }

  function defaultProvider() {
    const available = options.connectors().filter((connector) => !connector.hidden);
    return (available.find((connector) => connector.status === "detected")?.id ?? available[0]?.id ?? "codex") as GraphAgent["providerId"];
  }

  function addEdge(edge: GraphEdge) {
    if (!definition || !editable()) return;
    if (execution) {
      const executionId = execution.id;
      void apiCall(() => api.addGraphEdge({ executionId, edge }));
      return;
    }
    try {
      const candidate = validateGraph({ ...definition, edges: [...definition.edges, edge] });
      setNote(`Added ${edgeLabel(edge.kind).toLowerCase()} relationship.`);
      changeDefinition(candidate);
    } catch (error) {
      setError(messageOf(error));
    }
  }

  function cancelConnection() {
    connectionSource = undefined;
    signal.changed();
  }

  function runDisabledReason() {
    if (!definition) return "No graph is open.";
    if (!saved || !graphId) return "Save this graph before running it.";
    if (dirty) return "Save your changes before running this graph.";
    const issue = graphExecutableIssues(definition, options.folder())[0];
    if (issue) return issue;
    if (!definition.agents.some((agent) => agent.providerId)) return "Add a connector to at least one agent.";
    return "";
  }

  function step(from: GraphDefinition[], to: GraphDefinition[]) {
    if (!definition || execution || definition.legacy) return;
    const next = from.pop();
    if (!next) return;
    to.push(definition);
    definition = next;
    editedFieldKey = undefined;
    dirty = true;
    render();
  }

  function trackLayout(id: string, initialRevision: number) {
    layoutPersistence = createAgentGraphLayoutPersistence({
      api, graphId: id, initialRevision,
      status: setStatus,
      restore(layout) {
        if (layout.graphId !== graphId) return false;
        canvas.restore(layout.positions, layout.viewport);
        return true;
      },
    });
  }

  function resetViewState() {
    definition = undefined;
    selected = undefined;
    replayRevision = undefined;
    connectionSource = undefined;
    undoStack.length = 0;
    redoStack.length = 0;
    agentEdits.clear();
    editedFieldKey = undefined;
    errorMessage = "";
    noteMessage = "";
    openFailure = "";
    dirty = false;
    saving = false;
    runDialogOpen = false;
    canvas.reset();
  }

  function setDefinition(next: GraphDefinition, layout?: GraphLayout) {
    definition = next;
    canvas.reset(layout?.positions, layout?.viewport);
    render();
  }

  function agentIds(value: GraphDefinition) {
    return new Set(value.agents.map((agent) => agent.id));
  }

  return {
    options,
    canvas,
    use: signal.use,
    snapshot: () => ({
      definition, execution, graphId, saved, dirty, saving, selected, replayRevision, connectionSource, edgeKind,
      inspectorOpen, errorMessage, noteMessage, openFailure, saveStatus, runDialogOpen,
      editable: editable(), canUndo: undoStack.length > 0, canRedo: redoStack.length > 0,
    }),
    runDisabledReason,
    isDirty: () => dirty,
    flushLayout: async () => { await layoutPersistence?.flush(); },
    /** True once after a graph opens, so the view can move focus to its title. */
    takeTitleFocus() {
      const wanted = focusTitle;
      focusTitle = false;
      return wanted;
    },
    endFieldEdit() { editedFieldKey = undefined; },
    setInspector(open: boolean) {
      inspectorOpen = open;
      signal.changed();
    },
    selectAgent: (id: string) => select({ kind: "agent", id }),
    selectEdge: (id: string) => select({ kind: "edge", id }),
    setEdgeKind(kind: GraphEdge["kind"]) {
      edgeKind = kind;
      signal.changed();
    },
    setReplay(value: number | undefined) {
      replayRevision = value;
      signal.changed();
    },
    undo: () => step(undoStack, redoStack),
    redo: () => step(redoStack, undoStack),

    startConnection(configId: string) {
      if (!editable()) return;
      connectionSource = configId;
      signal.changed();
    },
    cancelConnection,
    finishConnection(targetId: string) {
      if (!connectionSource) return;
      const from = connectionSource;
      cancelConnection();
      if (from === targetId) setError("A relationship cannot connect an agent to itself.");
      else if (definition?.edges.some((edge) => edge.from === from && edge.to === targetId && edge.kind === edgeKind)) {
        setError("That relationship already exists.");
      } else addEdge({ id: randomId("edge"), from, to: targetId, kind: edgeKind });
    },
    removeEdge(edgeId: string) {
      if (!definition || !editable()) return;
      if (execution) {
        const executionId = execution.id;
        void apiCall(() => api.removeGraphEdge({ executionId, edgeId }));
        return;
      }
      if (!definition.edges.some((edge) => edge.id === edgeId)) return;
      selected = undefined;
      changeDefinition({ ...definition, edges: definition.edges.filter((edge) => edge.id !== edgeId) });
    },
    changeEdgeKind(edgeId: string, kind: GraphEdge["kind"]) {
      if (!definition || definition.legacy) return;
      try {
        changeDefinition(validateGraph({
          ...definition,
          edges: definition.edges.map((edge) => edge.id === edgeId ? { ...edge, kind } : edge),
        }));
      } catch (error) {
        setError(messageOf(error));
      }
    },

    addAgent() {
      if (!definition || !editable() || definition.agents.length >= MAX_GRAPH_AGENTS) return;
      const agent = blankAgent(defaultProvider(), definition.agents.length + 1);
      if (execution) {
        const executionId = execution.id;
        void apiCall(() => api.addGraphAgent({ executionId, agent }));
        return;
      }
      selected = { kind: "agent", id: agent.id };
      changeDefinition({ ...definition, agents: [...definition.agents, agent] });
    },
    removeAgent(configId: string) {
      if (!definition || !editable()) return;
      const runtime = runtimeOf(execution, configId);
      if (execution && runtime) {
        if (runtime.status === "queued" || runtime.status === "running") {
          setError("Stop this agent before removing it from the graph.");
          return;
        }
        const executionId = execution.id;
        void apiCall(() => api.removeGraphAgent({ executionId, agentId: configId }));
        return;
      }
      if (!definitionAgent(definition, configId)) return;
      if (definition.agents.length <= 1) {
        setError("Keep at least one agent in the graph.");
        return;
      }
      selected = undefined;
      changeDefinition({
        ...definition,
        agents: definition.agents.filter((entry) => entry.id !== configId),
        edges: definition.edges.filter((edge) => edge.from !== configId && edge.to !== configId),
      });
    },
    /** Authoring only: a copy is a new agent in the same draft, never a runtime change. */
    duplicateAgent(configId: string) {
      if (!definition || !editable() || execution || definition.agents.length >= MAX_GRAPH_AGENTS) return;
      const index = definition.agents.findIndex((entry) => entry.id === configId);
      const agent = definition.agents[index];
      if (!agent) return;
      const copy: GraphAgent = { ...agent, id: randomId("agent"), name: `${agent.name} copy`.slice(0, 80) };
      const agents = [...definition.agents];
      agents.splice(index + 1, 0, copy);
      selected = { kind: "agent", id: copy.id };
      setNote(`Duplicated ${agent.name}.`);
      changeDefinition({ ...definition, agents });
    },
    changeAgent(configId: string, change: Partial<GraphAgent>) {
      const agent = definitionAgent(definition, configId);
      if (!definition || definition.legacy || !agent) return;
      const field = Object.keys(change)[0];
      changeDefinition({
        ...definition,
        agents: definition.agents.map((entry) => entry.id === configId ? changedAgent(agent, change) : entry),
      }, field === "providerId" || field === "mode" ? undefined : `agent:${configId}:${field}`);
    },
    changeGraph(change: Partial<Pick<GraphDefinition, "name" | "description">>) {
      if (!definition || definition.legacy) return;
      changeDefinition({ ...definition, ...change }, `graph:${Object.keys(change)[0]}`);
    },
    changePolicy(change: Partial<GraphPolicy>) {
      if (!definition || definition.legacy) return;
      const field = Object.keys(change)[0];
      changeDefinition({ ...definition, policies: { ...definition.policies, ...change } },
        field === "approveDelegations" ? undefined : `graph:${field}`);
    },

    /** The unsaved configuration for an agent in a live execution. */
    agentEdit: (configId: string) => agentEdits.get(configId) ?? definitionAgent(definition, configId),
    editAgent(configId: string, change: Partial<GraphAgent>) {
      const agent = agentEdits.get(configId) ?? definitionAgent(definition, configId);
      if (!agent) return;
      agentEdits.set(configId, changedAgent(agent, change));
      signal.changed();
    },
    async applyAgentEdit(configId: string) {
      const agent = agentEdits.get(configId) ?? definitionAgent(definition, configId);
      if (!execution || !agent) return;
      const executionId = execution.id;
      if (!await apiCall(() => api.updateGraphAgent({ executionId, agentId: configId, agent: structuredClone(agent) }))) return;
      agentEdits.delete(configId);
      setNote("Agent configuration updated for future turns.");
    },

    arrange() {
      if (!definition) return;
      const { agents, edges } = definition;
      const layers = new Map(agents.map((agent) => [agent.id, 0]));
      for (let pass = 0; pass < agents.length; pass++) {
        for (const edge of edges) {
          const from = layers.get(edge.from);
          const to = layers.get(edge.to);
          if (from === undefined || to === undefined) continue;
          if (to <= from) layers.set(edge.to, Math.min(agents.length - 1, from + 1));
        }
      }
      const rows = new Map<number, number>();
      const points = new Map<string, { x: number; y: number }>();
      for (const agent of agents) {
        const layer = layers.get(agent.id) ?? 0;
        const row = rows.get(layer) ?? 0;
        rows.set(layer, row + 1);
        points.set(agent.id, { x: layer * 310, y: row * 170 });
      }
      canvas.arrange(points);
      setStatus("Layout arranged. Positions are saved separately from the graph.");
    },

    async save() {
      if (!definition || saving || definition.legacy) return;
      saving = true;
      setError("");
      try {
        const stored = await api.saveAgentGraph({ definition: structuredClone(definition), expectedRevision: revision });
        definition = stored.data;
        revision = stored.revision;
        graphId = stored.data.id;
        saved = true;
        dirty = false;
        undoStack.length = 0;
        redoStack.length = 0;
        editedFieldKey = undefined;
        savedAgentIds = agentIds(definition);
        if (layoutPersistence) layoutPersistence.change(snapshot());
        else {
          const storedLayout = await api.saveAgentGraphLayout({ layout: snapshot(), expectedRevision: 0 });
          trackLayout(graphId, storedLayout.revision);
        }
        setStatus("Graph saved.");
        options.onSaved(graphId);
        render();
      } catch (error) {
        setError(messageOf(error));
      } finally {
        saving = false;
        signal.changed();
      }
    },
    openRunDialog() {
      const reason = runDisabledReason();
      if (reason) {
        setError(reason);
        return;
      }
      runDialogOpen = true;
      signal.changed();
    },
    closeRunDialog() {
      runDialogOpen = false;
      signal.changed();
    },
    async start(tasks: Record<string, string>) {
      const created = await api.startGraphExecution({ graphId: definition!.id, definitionRevision: revision, tasks });
      runDialogOpen = false;
      execution = created;
      definition = created.definition;
      savedAgentIds = agentIds(definition);
      selected = undefined;
      setNote("Graph started. Agents that are waiting for a turn slot show as Queued.");
      options.onExecutionStarted(created);
      render();
    },
    async stop() {
      if (!execution) return;
      try {
        await api.stopGraphExecution({ executionId: execution.id });
        setNote("Stopping this graph’s owned runs. Other graphs and chats are unaffected.");
      } catch (error) {
        setError(messageOf(error));
      }
    },
    /** Removes the saved definition only; its recorded runs and every worktree stay. */
    async deleteGraph() {
      if (!definition || !saved || !graphId || execution || definition.legacy) return;
      if (!confirm(`Delete ${definition.name} from your agent graphs? Run records and worktrees are kept.`)) return;
      const id = graphId;
      try {
        await api.deleteAgentGraph({ id, expectedRevision: revision });
        options.onGraphDeleted?.(id);
      } catch (error) {
        setError(messageOf(error));
      }
    },
    /** Deleting a record never stops work and never deletes the worktree it used. */
    async deleteExecution() {
      if (!execution || executionActive(execution)) return;
      if (!confirm(`Delete this recorded run of ${execution.definition.name}? Its worktree stays on disk.`)) return;
      const { id } = execution;
      try {
        await api.deleteGraphExecution({ executionId: id });
        options.onDeleted?.(id);
      } catch (error) {
        setError(messageOf(error));
      }
    },
    async retryAgent(configId: string) {
      if (!execution) return;
      const executionId = execution.id;
      await apiCall(() => api.retryGraphAgent({ executionId, agentId: configId }),
        "Retry queued. The graph will schedule it at the next safe boundary.");
    },
    async decideApproval(approvalId: string, approve: boolean) {
      if (!execution) return;
      const executionId = execution.id;
      await apiCall(() => api.approveGraphDelegation({ executionId, approvalId, approve }),
        approve ? "Delegation approved." : "Delegation rejected.");
    },
    /** Resolves to true once the task or message was accepted. */
    async sendDelegation(from: string, edgeId: string, task: string) {
      const edge = definition?.edges.find((entry) => entry.id === edgeId);
      if (!execution || !edge || (edge.kind !== "delegation" && edge.kind !== "communication")) return false;
      try {
        const result = await api.delegateGraphTask({ executionId: execution.id, from, to: edge.to, kind: edge.kind, task });
        if (result.approval) setNote("Delegation is waiting for approval.");
        else if (result.execution) {
          applyExecution(result.execution);
          setNote(edge.kind === "delegation" ? "Task delegated." : "Message queued for the target’s next turn.");
        }
        return true;
      } catch (error) {
        setError(messageOf(error));
        return false;
      }
    },

    async showGraph(id: string) {
      const wasExecution = Boolean(execution);
      execution = undefined;
      if (!wasExecution && saved && graphId === id && definition) {
        render();
        return;
      }
      resetViewState();
      setStatus("Loading graph…");
      try {
        const stored = await api.readAgentGraph(id);
        if (!stored) throw new Error("This graph is no longer saved.");
        const storedLayout = await api.readAgentGraphLayout(id);
        graphId = id;
        revision = stored.revision;
        saved = true;
        savedAgentIds = agentIds(stored.data);
        setDefinition(stored.data, storedLayout?.data);
        trackLayout(id, storedLayout?.revision ?? 0);
        focusTitle = true;
        setStatus("Layout and graph loaded.");
      } catch (error) {
        openFailure = "Could not open this graph.";
        setError(messageOf(error));
      }
    },
    async showExecution(id: string) {
      execution = undefined;
      resetViewState();
      setStatus("Loading execution…");
      try {
        const stored = await api.readGraphExecution(id);
        if (!stored) throw new Error("This execution is no longer recorded.");
        const next = stored.data;
        let storedLayout;
        savedAgentIds = undefined;
        try {
          const savedGraph = await api.readAgentGraph(next.graphId);
          if (savedGraph) {
            savedAgentIds = agentIds(savedGraph.data);
            storedLayout = await api.readAgentGraphLayout(next.graphId);
          }
        } catch {
          // A deleted graph still leaves its recorded execution readable.
        }
        execution = next;
        graphId = next.graphId;
        revision = next.definitionRevision;
        saved = Boolean(savedAgentIds);
        setDefinition(next.definition, storedLayout?.data);
        if (savedAgentIds) trackLayout(next.graphId, storedLayout?.revision ?? 0);
        else layoutPersistence = undefined;
        focusTitle = true;
        setStatus("Execution loaded. Recorded state is read-only unless it is still active.");
      } catch (error) {
        openFailure = "Could not open this execution.";
        setError(messageOf(error));
      }
    },
    showNew() {
      execution = undefined;
      graphId = undefined;
      revision = 0;
      saved = false;
      savedAgentIds = undefined;
      layoutPersistence = undefined;
      resetViewState();
      dirty = true;
      const draft = blankGraph(defaultProvider());
      selected = { kind: "agent", id: draft.agents[0]!.id };
      setDefinition(draft);
      focusTitle = true;
      setStatus("New draft. Save it before running.");
    },
    updateExecution: applyExecution,
  };
}

export type AgentGraphModel = ReturnType<typeof createAgentGraphModel>;
