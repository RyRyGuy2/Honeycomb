import type { Connector, HoneycombApi, ProjectFolder, WorkspaceMode } from "../shared/contracts.js";
import { isCliProvider, supportsWorktreeEditing } from "../shared/editing.js";
import {
  GRAPH_VERSION, MAX_GRAPH_AGENTS, MAX_GRAPH_EDGES, MAX_GRAPH_MESSAGE, MAX_GRAPH_TASK,
  graphDraftIssues, graphExecutableIssues, validateGraph,
} from "../shared/agent-graph.js";
import type {
  GraphAgent, GraphDefinition, GraphEdge, GraphExecution, GraphExecutionAgent, GraphExecutionStatus, GraphLayout,
} from "../shared/agent-graph.js";
import { placeGraphNodes } from "./workflow-graph.js";
import { createAgentGraphLayoutPersistence } from "./graph-layout-persistence.js";
import { CAPABILITY_PROVENANCE, graphCapabilityFacts, graphCapabilities, graphCapabilityNotes } from "../shared/graph-capabilities.js";
import { graphReplay } from "../shared/graph-replay.js";

const SVG = "http://www.w3.org/2000/svg";
const CARD_WIDTH = 220;
const CARD_HEIGHT = 110;
const MAX_EVENTS = 16;
const MAX_MESSAGES = 14;
const EDGE_KINDS: ReadonlyArray<readonly [GraphEdge["kind"], string]> = [
  ["delegation", "Delegation"],
  ["dependency", "Dependency"],
  ["result-forwarding", "Result forwarding"],
  ["communication", "Communication"],
];
const TERMINAL: readonly GraphExecutionStatus[] = ["completed", "failed", "cancelled", "interrupted"];

export interface AgentGraphViewOptions {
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

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(label: string, action: () => void, className = "button button-small") {
  const node = element("button", className, label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function randomId(prefix: string) {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

function clamp(value: number) {
  return Math.max(-1_000_000, Math.min(1_000_000, value));
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function statusLabel(status: string) {
  return ({
    pending: "Not started", queued: "Queued", running: "Running", waiting: "Waiting",
    stopping: "Stopping", completed: "Completed", failed: "Failed", cancelled: "Stopped",
    blocked: "Blocked", skipped: "Skipped", interrupted: "Interrupted",
  } as Record<string, string>)[status] ?? status;
}

function edgeLabel(kind: GraphEdge["kind"]) {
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

function executionActive(execution: GraphExecution | undefined) {
  return Boolean(execution && !TERMINAL.includes(execution.status));
}

function runtimeOf(execution: GraphExecution | undefined, configId: string) {
  return execution?.agents.find((agent) => agent.configId === configId);
}

function definitionAgent(definition: GraphDefinition | undefined, configId: string) {
  return definition?.agents.find((agent) => agent.id === configId);
}

function runtimeName(execution: GraphExecution | undefined, id: string) {
  const runtime = execution?.agents.find((agent) => agent.id === id);
  const configId = runtime?.configId ?? id;
  return definitionAgent(execution?.definition, configId)?.name ?? id;
}

/**
 * A single editable canvas for graph drafts and live executions. Layout changes
 * are always local-safe; definition changes are validated by the main process.
 */
export function createAgentGraphView(options: AgentGraphViewOptions) {
  const root = element("section", "agent-graph agent-graph-editor");
  const header = element("header", "agent-graph-header");
  const heading = element("div", "agent-graph-heading");
  const title = element("h1", "", "Agent graph");
  title.tabIndex = -1;
  const subtitle = element("p", "");
  heading.append(title, subtitle);
  const controls = element("div", "agent-graph-controls");

  const back = button("Workflows", () => options.onBack());
  const undoButton = button("Undo", () => undo());
  const redoButton = button("Redo", () => redo());
  const addAgentButton = button("Add agent", () => addAgent());
  const edgeKind = element("select", "workflow-input agent-graph-edge-kind");
  edgeKind.setAttribute("aria-label", "Relationship type for a new connection");
  for (const [kind, label] of EDGE_KINDS) {
    const option = element("option", "", label);
    option.value = kind;
    edgeKind.append(option);
  }
  const connectHint = element("span", "agent-graph-connect-hint");
  const autoLayout = button("Auto-layout", () => arrange());
  const fitButton = button("Fit", () => fit());
  const saveButton = button("Save", () => void save(), "button button-small button-primary");
  const runButton = button("Run graph", () => openRunDialog(), "button button-small button-primary");
  const stopButton = button("Stop graph", () => void stopExecution(), "button button-small");
  const inspectorToggle = button("Hide inspector", () => setInspector(Boolean(inspector.hidden)));
  inspectorToggle.setAttribute("aria-expanded", "true");
  inspectorToggle.setAttribute("aria-controls", "agent-graph-editor-inspector");
  const zoomLabel = element("span", "agent-graph-zoom");
  const zoomOut = button("−", () => zoomAt(0.8));
  const zoomIn = button("+", () => zoomAt(1.25));
  zoomOut.setAttribute("aria-label", "Zoom out");
  zoomIn.setAttribute("aria-label", "Zoom in");
  controls.append(back, addAgentButton, edgeKind, undoButton, redoButton, connectHint, autoLayout, fitButton,
    zoomOut, zoomLabel, zoomIn, saveButton, runButton, stopButton, inspectorToggle);
  header.append(heading, controls);

  const messages = element("div", "agent-graph-messages");
  const errorText = element("p", "workflow-error");
  errorText.hidden = true;
  errorText.setAttribute("role", "alert");
  const noteText = element("p", "workflow-note");
  noteText.hidden = true;
  noteText.setAttribute("role", "status");
  messages.append(errorText, noteText);

  const layout = element("div", "agent-graph-layout");
  const viewport = element("div", "agent-graph-viewport");
  viewport.tabIndex = 0;
  viewport.setAttribute("aria-label", "Agent graph canvas. Use arrow keys to pan, plus and minus to zoom, and Home to fit.");
  const world = element("div", "agent-graph-world");
  const lines = document.createElementNS(SVG, "svg");
  lines.classList.add("agent-graph-lines");
  const cards = element("div", "agent-graph-cards");
  world.append(lines, cards);
  const minimap = document.createElementNS(SVG, "svg");
  minimap.classList.add("agent-graph-minimap");
  minimap.setAttribute("aria-hidden", "true");
  viewport.append(world, minimap);
  const inspector = element("aside", "agent-graph-inspector");
  inspector.id = "agent-graph-editor-inspector";
  inspector.setAttribute("aria-label", "Agent graph inspector");
  layout.append(viewport, inspector);
  const saveStatus = element("p", "agent-graph-save-status");
  saveStatus.setAttribute("role", "status");
  root.append(header, messages, layout, saveStatus);

  const cardsById = new Map<string, HTMLElement>();
  const pathsById = new Map<string, SVGPathElement>();
  const minimapById = new Map<string, SVGRectElement>();
  const positions = new Map<string, { x: number; y: number }>();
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
  let scale = 1;
  let x = 40;
  let y = 50;
  let graphSignature = "";
  let inspectorSignature = "";
  let errorMessage = "";
  let noteMessage = "";
  let dirty = false;
  let saving = false;
  let initialized = false;
  let restored = false;
  let drag: { pointer: number; x: number; y: number; originX: number; originY: number } | undefined;
  let nodeDrag: { pointer: number; id: string; x: number; y: number; originX: number; originY: number; moved: boolean } | undefined;
  let suppressClick = false;
  let editedFieldKey: string | undefined;

  function editable() {
    return Boolean(definition && !definition.legacy && (!execution || executionActive(execution)));
  }

  function readOnlyReason() {
    if (definition?.legacy) return "This is a read-only workflow projection. Edit the original workflow instead.";
    if (execution && !executionActive(execution)) return "This execution has finished. Its recorded state is read-only.";
    return "";
  }

  function setError(value: string) {
    errorMessage = value;
    if (value) noteMessage = "";
    renderMessages();
  }

  function setNote(value: string) {
    noteMessage = value;
    if (value) errorMessage = "";
    renderMessages();
  }

  function renderMessages() {
    errorText.hidden = !errorMessage;
    errorText.textContent = errorMessage;
    noteText.hidden = !noteMessage;
    noteText.textContent = noteMessage;
  }

  function setStatus(value: string) {
    saveStatus.textContent = value;
  }

  function runtimeStatus(configId: string) {
    const runtime = runtimeOf(execution, configId);
    return runtime?.status ?? (saved || !definition ? "pending" : "pending");
  }

  function displayStatus(configId: string) {
    if (definition?.legacy) return "Compatibility";
    return statusLabel(runtimeStatus(configId));
  }

  function activityFor(configId: string) {
    const runtime = runtimeOf(execution, configId);
    if (runtime) {
      if (runtime.error) return runtime.error;
      if (runtime.currentRunId) return "A turn is running.";
      if (runtime.task) return `Queued task: ${runtime.task}`;
      if (runtime.result) return runtime.result;
      if (runtime.status === "queued") return "Waiting for a turn slot.";
      if (runtime.status === "blocked") return runtime.error ?? "Waiting for a prerequisite.";
      if (runtime.status === "pending") return "Ready for a task.";
    }
    const agent = definitionAgent(definition, configId);
    return agent?.instructions ?? "";
  }

  function snapshot(): GraphLayout {
    const allowed = savedAgentIds;
    return {
      version: GRAPH_VERSION,
      graphId: graphId ?? definition?.id ?? "draft",
      positions: [...positions].filter(([id]) => !allowed || allowed.has(id))
        .map(([agentId, point]) => ({ agentId, ...point })),
      viewport: { x, y, zoom: scale },
    };
  }

  function layoutChanged() {
    layoutPersistence?.change(snapshot());
  }

  function bounds() {
    const points = definition?.agents.flatMap((agent) => positions.get(agent.id) ? [positions.get(agent.id)!] : []) ?? [];
    if (!points.length) return { x: 0, y: 0, width: CARD_WIDTH, height: CARD_HEIGHT };
    const left = Math.min(...points.map((point) => point.x));
    const top = Math.min(...points.map((point) => point.y));
    return {
      x: left, y: top,
      width: Math.max(...points.map((point) => point.x + CARD_WIDTH)) - left,
      height: Math.max(...points.map((point) => point.y + CARD_HEIGHT)) - top,
    };
  }

  function geometry() {
    if (!definition) return;
    const frame = bounds();
    lines.style.left = `${frame.x}px`;
    lines.style.top = `${frame.y}px`;
    lines.setAttribute("width", String(frame.width));
    lines.setAttribute("height", String(frame.height));
    lines.setAttribute("viewBox", `${frame.x} ${frame.y} ${frame.width} ${frame.height}`);
    minimap.setAttribute("viewBox", `${frame.x} ${frame.y} ${frame.width} ${frame.height}`);
    for (const agent of definition.agents) {
      const point = positions.get(agent.id);
      const card = cardsById.get(agent.id);
      const mini = minimapById.get(agent.id);
      if (!point || !card || !mini) continue;
      card.style.left = `${point.x}px`;
      card.style.top = `${point.y}px`;
      mini.setAttribute("x", String(point.x));
      mini.setAttribute("y", String(point.y));
    }
    for (const edge of definition.edges) {
      const source = positions.get(edge.from);
      const target = positions.get(edge.to);
      const path = pathsById.get(edge.id);
      if (!source || !target || !path) continue;
      if (Math.abs(source.y - target.y) < CARD_HEIGHT / 2) {
        const forward = target.x >= source.x;
        const start = source.x + (forward ? CARD_WIDTH : 0);
        const end = target.x + (forward ? 0 : CARD_WIDTH);
        const bend = forward ? 40 : -40;
        path.setAttribute("d", `M ${start} ${source.y + 55} C ${start + bend} ${source.y + 55}, ${end - bend} ${target.y + 55}, ${end} ${target.y + 55}`);
      } else {
        const forward = target.y > source.y;
        const startY = source.y + (forward ? CARD_HEIGHT : 0);
        const endY = target.y + (forward ? 0 : CARD_HEIGHT);
        const bend = forward ? 40 : -40;
        path.setAttribute("d", `M ${source.x + 110} ${startY} C ${source.x + 110} ${startY + bend}, ${target.x + 110} ${endY - bend}, ${target.x + 110} ${endY}`);
      }
    }
  }

  function transform() {
    x = clamp(x);
    y = clamp(y);
    world.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  }

  function zoomAt(factor: number, cx = viewport.clientWidth / 2, cy = viewport.clientHeight / 2) {
    const next = Math.min(2, Math.max(0.15, scale * factor));
    x = cx - (cx - x) * next / scale;
    y = cy - (cy - y) * next / scale;
    scale = next;
    transform();
    layoutChanged();
  }

  function fit(save = true) {
    const { x: left, y: top, width, height } = bounds();
    scale = Math.min(1, Math.max(0.15, Math.min((viewport.clientWidth - 80) / width, (viewport.clientHeight - 70) / height)));
    x = Math.max(24, (viewport.clientWidth - width * scale) / 2) - left * scale;
    y = Math.max(35, (viewport.clientHeight - height * scale) / 2) - top * scale;
    transform();
    if (save) layoutChanged();
  }

  function setInspector(show: boolean) {
    inspector.hidden = !show;
    layout.classList.toggle("inspector-hidden", !show);
    inspectorToggle.textContent = show ? "Hide inspector" : "Show inspector";
    inspectorToggle.setAttribute("aria-expanded", String(show));
  }

  function selectAgent(configId: string) {
    setInspector(true);
    selected = { kind: "agent", id: configId };
    renderCards();
    renderInspector();
  }

  function selectEdge(edgeId: string) {
    setInspector(true);
    selected = { kind: "edge", id: edgeId };
    renderCards();
    renderInspector();
  }

  function clearSelection() {
    selected = undefined;
    renderCards();
    renderInspector();
  }

  function cancelConnection() {
    connectionSource = undefined;
    connectHint.textContent = "";
    renderCards();
    renderHeader();
  }

  function startConnection(configId: string) {
    if (!editable()) return;
    connectionSource = configId;
    connectHint.textContent = `Connecting from ${definitionAgent(definition, configId)?.name ?? configId}. Choose a target.`;
    renderCards();
    renderHeader();
  }

  function finishConnection(targetId: string) {
    if (!connectionSource) return;
    const from = connectionSource;
    cancelConnection();
    if (from === targetId) {
      setError("A relationship cannot connect an agent to itself.");
      return;
    }
    const kind = edgeKind.value as GraphEdge["kind"];
    if (definition?.edges.some((edge) => edge.from === from && edge.to === targetId && edge.kind === kind)) {
      setError("That relationship already exists.");
      return;
    }
    const edge: GraphEdge = { id: randomId("edge"), from, to: targetId, kind };
    addEdge(edge);
  }

  function addEdge(edge: GraphEdge) {
    if (!definition || !editable()) return;
    if (execution) {
      void apiCall(() => options.api.addGraphEdge({ executionId: execution!.id, edge }));
      return;
    }
    try {
      const candidate = validateGraph({ ...definition, edges: [...definition.edges, edge] });
      undoStack.push(clone(definition));
      redoStack.length = 0;
      definition = candidate;
      dirty = true;
      noteMessage = `Added ${edgeLabel(edge.kind).toLowerCase()} relationship.`;
      errorMessage = "";
      render();
    } catch (error) {
      setError(messageOf(error));
    }
  }

  async function apiCall(operation: () => Promise<GraphExecution>) {
    try {
      const next = await operation();
      applyExecution(next);
    } catch (error) {
      setError(messageOf(error));
    }
  }

  function removeEdge(edgeId: string) {
    if (!definition || !editable()) return;
    if (execution) {
      void apiCall(() => options.api.removeGraphEdge({ executionId: execution!.id, edgeId }));
      return;
    }
    const edge = definition.edges.find((entry) => entry.id === edgeId);
    if (!edge) return;
    undoStack.push(clone(definition));
    redoStack.length = 0;
    definition = { ...definition, edges: definition.edges.filter((entry) => entry.id !== edgeId) };
    selected = undefined;
    dirty = true;
    render();
  }

  function addAgent() {
    if (!definition || !editable() || definition.agents.length >= MAX_GRAPH_AGENTS) return;
    const available = options.connectors().filter((connector) => !connector.hidden);
    const provider = available.find((connector) => connector.status === "detected")?.id
      ?? available[0]?.id ?? "codex";
    const agent = blankAgent(provider as GraphAgent["providerId"], definition.agents.length + 1);
    if (execution) {
      void apiCall(() => options.api.addGraphAgent({ executionId: execution!.id, agent }));
      return;
    }
    undoStack.push(clone(definition));
    redoStack.length = 0;
    definition = { ...definition, agents: [...definition.agents, agent] };
    selected = { kind: "agent", id: agent.id };
    dirty = true;
    render();
  }

  function removeAgent(configId: string) {
    if (!definition || !editable()) return;
    const runtime = runtimeOf(execution, configId);
    if (execution && runtime) {
      if (runtime.status === "queued" || runtime.status === "running") {
        setError("Stop this agent before removing it from the graph.");
        return;
      }
      void apiCall(() => options.api.removeGraphAgent({ executionId: execution!.id, agentId: configId }));
      return;
    }
    const agent = definitionAgent(definition, configId);
    if (!agent) return;
    if (definition.agents.length <= 1) {
      setError("Keep at least one agent in the graph.");
      return;
    }
    undoStack.push(clone(definition));
    redoStack.length = 0;
    definition = {
      ...definition,
      agents: definition.agents.filter((entry) => entry.id !== configId),
      edges: definition.edges.filter((edge) => edge.from !== configId && edge.to !== configId),
    };
    selected = undefined;
    dirty = true;
    render();
  }

  /** Authoring only: a copy is a new agent in the same draft, never a runtime change. */
  function duplicateAgent(configId: string) {
    if (!definition || !editable() || execution || definition.agents.length >= MAX_GRAPH_AGENTS) return;
    const agent = definitionAgent(definition, configId);
    if (!agent) return;
    const copy: GraphAgent = { ...agent, id: randomId("agent"), name: `${agent.name} copy`.slice(0, 80) };
    undoStack.push(clone(definition));
    redoStack.length = 0;
    const index = definition.agents.findIndex((entry) => entry.id === configId);
    const agents = [...definition.agents];
    agents.splice(index + 1, 0, copy);
    definition = { ...definition, agents };
    selected = { kind: "agent", id: copy.id };
    dirty = true;
    setNote(`Duplicated ${agent.name}.`);
    render();
  }

  function editUndo(key: string) {
    if (!definition || editedFieldKey === key) return;
    undoStack.push(clone(definition));
    redoStack.length = 0;
    editedFieldKey = key;
  }

  function undo() {
    if (!definition || execution || definition.legacy || !undoStack.length) return;
    redoStack.push(clone(definition));
    definition = undoStack.pop()!;
    editedFieldKey = undefined;
    dirty = true;
    render();
  }

  function redo() {
    if (!definition || execution || definition.legacy || !redoStack.length) return;
    undoStack.push(clone(definition));
    definition = redoStack.pop()!;
    editedFieldKey = undefined;
    dirty = true;
    render();
  }

  function arrange() {
    if (!definition) return;
    const layers = new Map(definition.agents.map((agent) => [agent.id, 0]));
    for (let pass = 0; pass < definition.agents.length; pass++) {
      for (const edge of definition.edges) {
        const from = layers.get(edge.from);
        const to = layers.get(edge.to);
        if (from === undefined || to === undefined) continue;
        if (to <= from) layers.set(edge.to, Math.min(definition.agents.length - 1, from + 1));
      }
    }
    const groups = new Map<number, string[]>();
    for (const agent of definition.agents) {
      const layer = layers.get(agent.id) ?? 0;
      groups.set(layer, [...(groups.get(layer) ?? []), agent.id]);
    }
    for (const [layer, ids] of groups) {
      ids.forEach((id, index) => positions.set(id, { x: layer * 310, y: index * 170 }));
    }
    geometry();
    layoutChanged();
    setStatus("Layout arranged. Positions are saved separately from the graph.");
  }

  function applyExecution(next: GraphExecution) {
    if (!execution || next.id !== execution.id) return;
    if (next.revision < execution.revision) return;
    execution = next;
    definition = next.definition;
    if (selected?.kind === "agent" && !definitionAgent(definition, selected.id)) selected = undefined;
    if (selected?.kind === "edge" && !definition?.edges.some((edge) => edge.id === selected?.id)) selected = undefined;
    render({ inspector: !inspectorHasFocus() });
  }

  function inspectorHasFocus() {
    const active = document.activeElement;
    return active instanceof HTMLElement && inspector.contains(active) &&
      Boolean(active.closest("input, textarea, select"));
  }

  function renderHeader() {
    if (!definition) return;
    const executionStatus = execution ? statusLabel(execution.status) : undefined;
    const queued = execution?.agents.filter((agent) => agent.status === "queued").length ?? 0;
    const pendingApprovals = execution?.approvals.filter((approval) => approval.status === "pending").length ?? 0;
    title.textContent = definition.name || "Agent graph";
    subtitle.textContent = execution
      ? `Execution · ${executionStatus}${queued ? ` · ${queued} queued` : ""}${pendingApprovals ? ` · ${pendingApprovals} approval${pendingApprovals === 1 ? "" : "s"}` : ""}`
      : saved
        ? `Saved graph · ${definition.agents.length} agent${definition.agents.length === 1 ? "" : "s"}${dirty ? " · unsaved changes" : ""}`
        : "Draft · not saved yet";
    const reason = readOnlyReason();
    if (reason) subtitle.textContent = `${subtitle.textContent} · ${reason}`;
    back.hidden = false;
    const canEdit = editable();
    undoButton.hidden = Boolean(execution);
    redoButton.hidden = Boolean(execution);
    saveButton.hidden = Boolean(execution);
    runButton.hidden = Boolean(execution);
    stopButton.hidden = !execution || !executionActive(execution);
    addAgentButton.disabled = !canEdit || definition.agents.length >= MAX_GRAPH_AGENTS;
    edgeKind.disabled = !canEdit;
    undoButton.disabled = !canEdit || !undoStack.length;
    redoButton.disabled = !canEdit || !redoStack.length;
    saveButton.disabled = saving || !dirty || Boolean(definition.legacy);
    const runIssue = runDisabledReason();
    runButton.disabled = Boolean(runIssue);
    runButton.title = runIssue ?? "";
    stopButton.disabled = !execution || execution.status === "stopping";
    connectHint.hidden = !connectionSource;
  }

  function runDisabledReason() {
    if (!definition) return "No graph is open.";
    if (!saved || !graphId) return "Save this graph before running it.";
    if (dirty) return "Save your changes before running this graph.";
    const issues = graphExecutableIssues(definition, options.folder());
    if (issues.length) return issues[0];
    if (!definition.agents.some((agent) => agent.providerId)) return "Add a connector to at least one agent.";
    return "";
  }

  function renderCards() {
    if (!definition) return;
    for (const agent of definition.agents) {
      const card = cardsById.get(agent.id);
      if (!card) continue;
      const runtime = runtimeOf(execution, agent.id);
      card.dataset.status = execution ? runtime?.status ?? "pending" : "pending";
      card.dataset.agentId = agent.id;
      card.classList.toggle("connecting", connectionSource === agent.id);
      card.classList.toggle("connect-target", Boolean(connectionSource) && connectionSource !== agent.id);
      card.setAttribute("aria-pressed", String(selected?.kind === "agent" && selected.id === agent.id));
      const provider = options.connectors().find((connector) => connector.id === agent.providerId)?.name
        ?? (agent.providerId || "No connector");
      const queueLabel = runtime?.status === "queued" ? "Queued · waiting for a turn slot" : displayStatus(agent.id);
      card.setAttribute("aria-label", `${agent.name}, ${provider}, ${queueLabel}. Select to inspect. Press C to connect. Use Alt and arrow keys to move.`);
      const name = element("span", "agent-graph-node-name", agent.name);
      const providerLine = element("span", "agent-graph-node-provider", `${provider}${agent.model ? ` · ${agent.model}` : ""}`);
      const statusLine = element("span", "agent-graph-node-status", queueLabel);
      const activity = element("span", "agent-graph-node-activity", activityFor(agent.id));
      const connect = element("button", "agent-graph-node-connect");
      connect.type = "button";
      connect.append(element("span", "agent-graph-node-connect-face", connectionSource === agent.id ? "Cancel" : "Connect"));
      connect.dataset.connect = agent.id;
      connect.setAttribute("aria-label", `${connectionSource === agent.id ? "Cancel connection from" : "Start a connection from"} ${agent.name}`);
      connect.disabled = !editable();
      connect.addEventListener("click", (event) => {
        event.stopPropagation();
        if (connectionSource === agent.id) cancelConnection();
        else startConnection(agent.id);
      });
      card.replaceChildren(name, providerLine, statusLine, activity, connect);
    }
  }

  function rebuildGraph() {
    if (!definition) return;
    const ids = definition.agents.map((agent) => agent.id);
    const updated = placeGraphNodes(ids, positions);
    positions.clear();
    for (const [id, point] of updated) positions.set(id, point);
    cardsById.clear();
    pathsById.clear();
    minimapById.clear();
    cards.replaceChildren();
    lines.replaceChildren();
    minimap.replaceChildren();
    const definitions = document.createElementNS(SVG, "defs");
    const marker = document.createElementNS(SVG, "marker");
    marker.setAttribute("id", "agent-graph-editor-arrow");
    marker.setAttribute("viewBox", "0 0 10 10");
    marker.setAttribute("refX", "9");
    marker.setAttribute("refY", "5");
    marker.setAttribute("markerWidth", "6");
    marker.setAttribute("markerHeight", "6");
    marker.setAttribute("orient", "auto-start-reverse");
    const arrow = document.createElementNS(SVG, "path");
    arrow.setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
    arrow.setAttribute("fill", "context-stroke");
    marker.append(arrow);
    definitions.append(marker);
    lines.append(definitions);
    for (const edge of definition.edges) {
      const path = document.createElementNS(SVG, "path");
      path.setAttribute("class", `agent-graph-edge ${edge.kind}`);
      path.setAttribute("marker-end", "url(#agent-graph-editor-arrow)");
      path.setAttribute("tabindex", "0");
      path.setAttribute("role", "button");
      const from = definitionAgent(definition, edge.from)?.name ?? edge.from;
      const to = definitionAgent(definition, edge.to)?.name ?? edge.to;
      path.setAttribute("aria-label", `${edgeLabel(edge.kind)}: ${from} to ${to}. Select to inspect.`);
      const title = document.createElementNS(SVG, "title");
      title.textContent = `${edgeLabel(edge.kind)}: ${from} → ${to}`;
      path.append(title);
      const select = () => selectEdge(edge.id);
      path.addEventListener("click", select);
      path.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          select();
        }
      });
      pathsById.set(edge.id, path);
      lines.append(path);
    }
    for (const agent of definition.agents) {
      const card = element("div", "agent-graph-node");
      card.tabIndex = 0;
      card.setAttribute("role", "button");
      card.addEventListener("click", (event) => {
        if (suppressClick || (event.target instanceof Element && event.target.closest("[data-connect]"))) return;
        if (connectionSource) finishConnection(agent.id);
        else selectAgent(agent.id);
      });
      card.addEventListener("keydown", (event) => {
        if (event.target !== card) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          if (connectionSource) finishConnection(agent.id);
          else selectAgent(agent.id);
          return;
        }
        if (event.key.toLowerCase() === "c") {
          event.preventDefault();
          startConnection(agent.id);
          return;
        }
        if (event.key === "Escape" && connectionSource) {
          event.preventDefault();
          cancelConnection();
          return;
        }
        if (!event.altKey || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
        const point = positions.get(agent.id);
        if (!point) return;
        const step = event.shiftKey ? 50 : 10;
        positions.set(agent.id, {
          x: clamp(point.x + (event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0)),
          y: clamp(point.y + (event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0)),
        });
        event.preventDefault();
        geometry();
        layoutChanged();
      });
      card.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 || (event.target instanceof Element && event.target.closest("button"))) return;
        const point = positions.get(agent.id);
        if (!point) return;
        nodeDrag = {
          pointer: event.pointerId, id: agent.id, x: event.clientX, y: event.clientY,
          originX: point.x, originY: point.y, moved: false,
        };
        card.setPointerCapture(event.pointerId);
      });
      card.addEventListener("pointermove", (event) => {
        if (!nodeDrag || nodeDrag.pointer !== event.pointerId || nodeDrag.id !== agent.id) return;
        const dx = event.clientX - nodeDrag.x;
        const dy = event.clientY - nodeDrag.y;
        if (!nodeDrag.moved && Math.hypot(dx, dy) < 4) return;
        nodeDrag.moved = true;
        positions.set(agent.id, { x: clamp(nodeDrag.originX + dx / scale), y: clamp(nodeDrag.originY + dy / scale) });
        geometry();
      });
      const finishDrag = (event: PointerEvent) => {
        if (!nodeDrag || nodeDrag.pointer !== event.pointerId || nodeDrag.id !== agent.id) return;
        const moved = nodeDrag.moved;
        nodeDrag = undefined;
        if (moved) {
          suppressClick = true;
          setTimeout(() => { suppressClick = false; }, 0);
          layoutChanged();
        }
      };
      card.addEventListener("pointerup", finishDrag);
      card.addEventListener("pointercancel", finishDrag);
      card.addEventListener("lostpointercapture", finishDrag);
      cardsById.set(agent.id, card);
      cards.append(card);
      const mini = document.createElementNS(SVG, "rect");
      mini.setAttribute("width", String(CARD_WIDTH));
      mini.setAttribute("height", String(CARD_HEIGHT));
      mini.setAttribute("rx", "12");
      minimapById.set(agent.id, mini);
      minimap.append(mini);
    }
    geometry();
    if (!initialized) {
      initialized = true;
      requestAnimationFrame(() => { if (!restored && !dirty) fit(false); });
    }
  }

  function render(settings: { inspector?: boolean } = {}) {
    if (!definition) {
      title.textContent = "Agent graph";
      subtitle.textContent = errorMessage || "Loading…";
      inspector.replaceChildren();
      return;
    }
    renderHeader();
    renderMessages();
    const signature = JSON.stringify([
      definition.agents.map((agent) => [agent.id, agent.name, agent.providerId, agent.model]),
      definition.edges,
      execution?.id ?? "",
      execution?.agents.map((agent) => [agent.id, agent.configId]),
    ]);
    if (signature !== graphSignature) {
      graphSignature = signature;
      rebuildGraph();
    }
    renderCards();
    geometry();
    transform();
    if (settings.inspector !== false) renderInspector();
  }

  function factList(rows: Array<[string, string]>) {
    const list = element("dl", "agent-graph-facts");
    for (const [label, value] of rows) list.append(element("dt", "", label), element("dd", "", value));
    return list;
  }

  function field(labelText: string, control: HTMLElement, hint?: string) {
    const wrap = element("label", "workflow-field");
    wrap.append(element("span", "workflow-field-label", labelText), control);
    if (hint) wrap.append(element("span", "workflow-field-hint", hint));
    return wrap;
  }

  function textInput(value: string, data: Record<string, string>, max = 200, placeholder = "") {
    const input = element("input", "workflow-input");
    input.type = "text";
    input.value = value;
    input.maxLength = max;
    input.placeholder = placeholder;
    input.autocomplete = "off";
    for (const [key, entry] of Object.entries(data)) input.dataset[key] = entry;
    return input;
  }

  function numberInput(value: number, data: Record<string, string>, min: number, max: number) {
    const input = element("input", "workflow-input workflow-number");
    input.type = "number";
    input.value = String(Math.round(value));
    input.min = String(min);
    input.max = String(max);
    input.step = "1";
    for (const [key, entry] of Object.entries(data)) input.dataset[key] = entry;
    return input;
  }

  function providerSelect(value: string, data: Record<string, string>) {
    const select = element("select", "workflow-input");
    for (const [key, entry] of Object.entries(data)) select.dataset[key] = entry;
    const connectors: Array<{ id: string; name: string }> = options.connectors()
      .filter((connector) => !connector.hidden)
      .map((connector) => ({ id: connector.id, name: connector.name }));
    if (value === "freebuff") connectors.push({ id: "freebuff", name: "Freebuff (manual handoff)" });
    if (value && !connectors.some((connector) => connector.id === value)) {
      connectors.push({ id: value, name: `${value} (unavailable)` });
    }
    const empty = element("option", "", "Choose a connector");
    empty.value = "";
    select.append(empty);
    for (const connector of connectors) {
      const option = element("option", "", connector.name);
      option.value = connector.id;
      select.append(option);
    }
    select.value = value;
    return select;
  }

  function modeSelect(value: WorkspaceMode, data: Record<string, string>) {
    const select = element("select", "workflow-input");
    for (const [key, entry] of Object.entries(data)) select.dataset[key] = entry;
    for (const [mode, label] of [["chat", "Chat"], ["code", "Code"]] as const) {
      const option = element("option", "", label);
      option.value = mode;
      select.append(option);
    }
    select.value = value;
    return select;
  }

  function agentForm(agent: GraphAgent, configId: string, live: boolean) {
    const data = live ? { "agent-edit": configId } : { "agent-field": configId };
    const prefix = live ? "edit" : "agent";
    const name = textInput(agent.name, { [`${prefix}-field`]: "name", [`${prefix}-id`]: configId }, 80);
    const provider = providerSelect(agent.providerId, { [`${prefix}-field`]: "providerId", [`${prefix}-id`]: configId });
    const model = textInput(agent.model, { [`${prefix}-field`]: "model", [`${prefix}-id`]: configId }, 200, "Connector default");
    const effort = textInput(agent.effort, { [`${prefix}-field`]: "effort", [`${prefix}-id`]: configId }, 40, "Connector default");
    const mode = modeSelect(agent.mode, { [`${prefix}-field`]: "mode", [`${prefix}-id`]: configId });
    const timeout = numberInput(agent.timeoutMs / 1000, { [`${prefix}-field`]: "timeout", [`${prefix}-id`]: configId }, 30, 1800);
    const edit = element("input");
    edit.type = "checkbox";
    edit.checked = agent.edit;
    edit.dataset[`${prefix}Field`] = "edit";
    edit.dataset[`${prefix}Id`] = configId;
    edit.disabled = agent.mode !== "code" || !supportsWorktreeEditing(agent.providerId);
    const editLabel = element("label", "workflow-check");
    editLabel.append(edit, element("span", "", "Edit in an isolated worktree"));
    const instructions = element("textarea", "workflow-input");
    instructions.rows = 5;
    instructions.maxLength = 4_000;
    instructions.value = agent.instructions;
    instructions.placeholder = "What should this agent do?";
    instructions.dataset[`${prefix}Field`] = "instructions";
    instructions.dataset[`${prefix}Id`] = configId;
    const children: HTMLElement[] = [
      field("Name", name),
      field("Connector", provider),
      field("Model", model, "Optional. The connector default is used when empty."),
      field("Thinking effort", effort),
      field("Mode", mode, "Code agents use the selected project. Chat agents do not."),
      field("Time limit (seconds)", timeout),
      editLabel,
      field("Instructions", instructions, `Up to 4,000 characters. Task text is added when this agent runs.`),
    ];
    if (agent.providerId) {
      for (const note of graphCapabilityNotes(agent)) children.push(element("p", "workflow-note", note));
      const details = element("details", "agent-graph-capabilities");
      details.append(element("summary", "", "What this connector can do"));
      details.append(factList(graphCapabilityFacts(graphCapabilities(agent.providerId))));
      details.append(element("p", "agent-graph-note", CAPABILITY_PROVENANCE));
      children.push(details);
    }
    if (live) {
      children.push(element("p", "workflow-note", "Changes apply to future turns. A running turn keeps its prompt and permissions."));
      const apply = button("Apply agent changes", () => void applyAgentEdit(configId));
      apply.className = "button button-primary";
      children.push(apply);
    }
    return children;
  }

  function edgeInspector(edge: GraphEdge) {
    const from = definitionAgent(definition, edge.from)?.name ?? edge.from;
    const to = definitionAgent(definition, edge.to)?.name ?? edge.to;
    const children: HTMLElement[] = [
      element("h2", "", edgeLabel(edge.kind)),
      element("p", "agent-graph-detail", `${from} → ${to}`),
      element("p", "agent-graph-note", edgeDescription(edge.kind)),
    ];
    if (editable() && !execution) {
      const kind = element("select", "workflow-input");
      kind.dataset.edgeField = "kind";
      kind.dataset.edgeId = edge.id;
      for (const [value, label] of EDGE_KINDS) {
        const option = element("option", "", label);
        option.value = value;
        kind.append(option);
      }
      kind.value = edge.kind;
      children.push(field("Relationship type", kind));
    }
    if (editable()) {
      const remove = button("Remove relationship", () => removeEdge(edge.id));
      children.push(remove);
    }
    return children;
  }

  function edgeDescription(kind: GraphEdge["kind"]) {
    return kind === "delegation"
      ? "The source may request a bounded task for the target. The target starts only when you delegate or approve a delegation."
      : kind === "dependency"
        ? "The target waits for the source task to complete successfully. Failure blocks the target with a retry or skip decision."
        : kind === "result-forwarding"
          ? "The source’s bounded result is delivered to the target’s next task once. It is treated as untrusted data."
          : "Explicit messages are queued for the target’s next safe turn. They are not injected into a running provider.";
  }

  function executionAgentInspector(configId: string) {
    const agent = definitionAgent(definition, configId);
    const runtime = runtimeOf(execution, configId);
    if (!agent) return [];
    const children: HTMLElement[] = [element("h2", "", agent.name)];
    if (runtime) {
      children.push(factList([
        ["Status", runtime.status === "queued" ? "Queued · waiting for a turn slot" : statusLabel(runtime.status)],
        ["Attempts", String(runtime.attempts.length)],
        ["Session", runtime.conversationId ?? "Starts with the first task"],
      ]));
      if (runtime.error) children.push(element("p", "workflow-error", runtime.error));
      if (runtime.result) children.push(element("h3", "", "Latest result"), element("p", "agent-graph-activity", runtime.result));
      if (runtime.conversationId) {
        const open = button("Open Honeycomb conversation", () => options.onOpenConversation(runtime.conversationId!, runtime.currentRunId ?? runtime.attempts.at(-1)?.runId));
        children.push(open);
      }
      if (["failed", "blocked", "cancelled", "skipped"].includes(runtime.status)) {
        const retry = button("Retry this agent", () => void retryAgent(configId));
        children.push(retry);
      }
      if (runtime.status === "queued" || runtime.status === "running") {
        children.push(element("p", "agent-graph-note", "This agent is owned by the execution. Stop the graph before changing or removing it."));
      }
    }
    const edit = agentEdits.get(configId) ?? clone(agent);
    agentEdits.set(configId, edit);
    children.push(element("h3", "", "Configuration"), ...agentForm(edit, configId, true));
    if (editable()) {
      const remove = button("Remove agent from execution", () => removeAgent(configId));
      remove.disabled = runtime?.status === "queued" || runtime?.status === "running";
      children.push(remove);
    }
    if (runtime && execution && executionActive(execution)) {
      children.push(...delegationForm(runtime));
    }
    children.push(element("p", "agent-graph-note", "Native provider resume, live steering, and provider child agents are unavailable. This agent continues through bounded Honeycomb conversation context."));
    return children;
  }

  function delegationForm(runtime: GraphExecutionAgent) {
    const edges = execution?.definition.edges.filter((edge) =>
      edge.from === runtime.configId && (edge.kind === "delegation" || edge.kind === "communication")) ?? [];
    const children: HTMLElement[] = [element("h3", "", "Delegate or message")];
    if (!edges.length) {
      children.push(element("p", "agent-graph-note", "Add a delegation or communication relationship from this agent first."));
      return children;
    }
    const select = element("select", "workflow-input");
    select.dataset.delegationEdge = "true";
    for (const edge of edges) {
      const option = element("option", "", `${edgeLabel(edge.kind)} → ${definitionAgent(execution?.definition, edge.to)?.name ?? edge.to}`);
      option.value = edge.id;
      select.append(option);
    }
    const task = element("textarea", "workflow-input");
    task.rows = 3;
    task.maxLength = MAX_GRAPH_TASK;
    task.placeholder = "Bounded task or message";
    task.dataset.delegationTask = "true";
    const send = button("Send", () => void sendDelegation(runtime.configId, select.value, task.value));
    send.className = "button button-primary";
    children.push(field("Relationship", select), field("Task or message", task), send);
    return children;
  }

  function approvalsSection() {
    const pending = execution?.approvals.filter((approval) => approval.status === "pending") ?? [];
    const section = element("section", "agent-graph-inspector-section");
    section.append(element("h3", "", "Delegation approvals"));
    if (!pending.length) {
      section.append(element("p", "agent-graph-note", "No delegations are waiting for approval."));
      return section;
    }
    for (const approval of pending) {
      const card = element("div", "agent-graph-approval");
      card.append(
        element("p", "", `${runtimeName(execution, approval.from)} → ${runtimeName(execution, approval.to)}`),
        element("p", "agent-graph-note", approval.task),
      );
      const actions = element("div", "workflow-actions");
      actions.append(
        button("Approve", () => void decideApproval(approval.id, true), "button button-small button-primary"),
        button("Reject", () => void decideApproval(approval.id, false)),
      );
      card.append(actions);
      section.append(card);
    }
    return section;
  }

  function messagesSection() {
    const section = element("section", "agent-graph-inspector-section");
    section.append(element("h3", "", "Recorded messages"));
    const entries = (execution?.messages ?? []).slice(-MAX_MESSAGES).reverse();
    if (!entries.length) {
      section.append(element("p", "agent-graph-note", "No messages have been recorded."));
      return section;
    }
    for (const entry of entries) {
      const card = element("div", "agent-graph-message");
      card.append(
        element("p", "agent-graph-message-head", `${entry.kind} · ${entry.from ? `${runtimeName(execution, entry.from)} → ` : ""}${runtimeName(execution, entry.to)}`),
        element("p", "agent-graph-activity", entry.text),
        element("p", "agent-graph-note", entry.status === "delivered" ? "Delivered" : entry.status === "failed" ? "Failed" : "Queued"),
      );
      section.append(card);
    }
    return section;
  }

  function eventsSection() {
    const section = element("section", "agent-graph-inspector-section");
    section.append(element("h3", "", "Recorded activity"));
    const entries = (execution?.events ?? []).slice(-MAX_EVENTS).reverse();
    if (!entries.length) {
      section.append(element("p", "agent-graph-note", "No activity has been recorded."));
      return section;
    }
    const list = element("ol", "agent-graph-events");
    for (const entry of entries) {
      list.append(element("li", "", `${new Date(entry.at).toLocaleTimeString()} · ${entry.text}`));
    }
    section.append(list);
    return section;
  }

  function graphSettings() {
    if (!definition) return [];
    const children: HTMLElement[] = [element("h2", "", definition.legacy ? "Workflow projection" : execution ? "Execution" : "Graph settings")];
    if (definition.legacy) {
      children.push(element("p", "workflow-note", "This graph is a read-only projection of an existing workflow. The legacy runner owns its gates and revisions."));
    }
    if (execution) {
      const queued = execution.agents.filter((agent) => agent.status === "queued").length;
      children.push(factList([
        ["Status", statusLabel(execution.status)],
        ["Started", new Date(execution.startedAt).toLocaleString()],
        ["Definition revision", String(execution.definitionRevision)],
        ["Queued agents", String(queued)],
        ["Project", execution.folder?.name ?? "Chat only"],
        ["Worktree", execution.worktree
          ? `${execution.worktree.branch} from ${execution.worktree.baseCommit.slice(0, 10)}`
          : "None yet. The first editing agent creates one."],
      ]));
      if (execution.worktree) {
        children.push(element("p", "agent-graph-note",
          "Every Code agent works in this worktree. A running writer keeps the others waiting, and you review and apply its changes in Chats."));
      }
      if (execution.error) children.push(element("p", "workflow-error", execution.error));
      children.push(element("p", "agent-graph-note", "Select an agent to inspect its session, retry a failure, or delegate a task. The canvas shows the immutable definition snapshot plus versioned live changes."));
      if (!executionActive(execution)) {
        children.push(button("Delete this run record", () => void deleteExecution()));
      }
      const replay = replaySection();
      if (replay) children.push(replay);
      children.push(outlineSection());
      return children;
    }
    const name = textInput(definition.name, { "graph-field": "name" }, 80);
    const description = textInput(definition.description, { "graph-field": "description" }, 400);
    const concurrency = numberInput(definition.policies.maxConcurrentAgents, { "graph-field": "maxConcurrentAgents" }, 1, Number.MAX_SAFE_INTEGER);
    const tasks = numberInput(definition.policies.maxTasks, { "graph-field": "maxTasks" }, 1, 1000);
    const messages = numberInput(definition.policies.maxMessages, { "graph-field": "maxMessages" }, 1, 1000);
    const approve = element("input");
    approve.type = "checkbox";
    approve.checked = definition.policies.approveDelegations;
    approve.dataset.graphField = "approveDelegations";
    const approveLabel = element("label", "workflow-check");
    approveLabel.append(approve, element("span", "", "Ask before a delegation starts another agent"));
    children.push(
      field("Name", name),
      field("Description", description),
      field("Maximum concurrent agents", concurrency, "Agents overlap only up to the lower of this limit and the agent run limit in Settings. Code agents wait for the running turns to finish."),
      field("Maximum tasks", tasks),
      field("Maximum messages", messages),
      approveLabel,
    );
    const issues = graphDraftIssues(definition);
    if (issues.length) {
      const list = element("ul", "agent-graph-issues");
      for (const issue of issues) list.append(element("li", "", issue));
      children.push(element("h3", "", "Before this graph can run"), list);
    }
    if (definition.legacy) {
      children.push(element("p", "agent-graph-note", "Legacy workflow projections cannot be edited here."));
    } else {
      children.push(element("p", "agent-graph-note", "Graphs save separately from workflows. Adding a relationship never starts work by itself."));
    }
    if (saved && graphId && !definition.legacy) children.push(button("Delete graph", () => void deleteGraph()));
    children.push(outlineSection());
    return children;
  }

  /** A recording only. Moving the slider never starts, resumes, or re-sends anything. */
  function replaySection() {
    if (!execution || execution.revision < 2) return undefined;
    const section = element("section", "agent-graph-inspector-section");
    section.append(element("h3", "", "Recorded replay"));
    const range = element("input", "agent-graph-replay");
    range.type = "range";
    range.min = "1";
    range.max = String(execution.revision);
    range.step = "1";
    range.value = String(replayRevision ?? execution.revision);
    range.setAttribute("aria-label", "Replay revision");
    const summary = element("p", "agent-graph-note");
    const entries = element("ol", "agent-graph-events");
    const missing = element("p", "agent-graph-note");
    function paint(revision: number | undefined) {
      if (!execution) return;
      const frame = graphReplay(execution, revision);
      range.value = String(frame.revision);
      summary.textContent = `Revision ${frame.revision} of ${execution.revision}. Recorded: ${frame.attempts.length} `
        + `${frame.attempts.length === 1 ? "attempt" : "attempts"}, ${frame.messages.length} `
        + `${frame.messages.length === 1 ? "message" : "messages"}, ${frame.approvals.length} `
        + `${frame.approvals.length === 1 ? "approval" : "approvals"}. Nothing is started by replaying.`;
      entries.replaceChildren(...frame.events.slice(-MAX_EVENTS).reverse().map((entry) =>
        element("li", "", `${new Date(entry.at).toLocaleTimeString()} · ${entry.text}`)));
      missing.textContent = `Not replayed: ${frame.missing.join("; ")}.`;
    }
    range.addEventListener("input", () => {
      replayRevision = Number(range.value);
      paint(replayRevision);
    });
    const latest = button("Show latest", () => {
      replayRevision = undefined;
      paint(undefined);
    });
    paint(replayRevision);
    section.append(range, latest, summary, entries, missing);
    return section;
  }

  /** A list alternative to the canvas, so every agent and relationship stays reachable by keyboard. */
  function outlineSection() {
    const section = element("section", "agent-graph-inspector-section");
    section.append(element("h3", "", "Outline"));
    const agents = element("ol", "agent-graph-outline");
    for (const agent of definition?.agents ?? []) {
      const runtime = runtimeOf(execution, agent.id);
      const item = element("li");
      item.append(button(agent.name, () => selectAgent(agent.id), "button button-small"),
        element("span", "agent-graph-note", runtime ? statusLabel(runtime.status) : displayStatus(agent.id)));
      agents.append(item);
    }
    section.append(agents);
    if (definition?.edges.length) {
      const relationships = element("ul", "agent-graph-outline");
      for (const edge of definition.edges) {
        const source = definitionAgent(definition, edge.from)?.name ?? edge.from;
        const target = definitionAgent(definition, edge.to)?.name ?? edge.to;
        const item = element("li");
        item.append(button(`${source} → ${target}`, () => selectEdge(edge.id), "button button-small"),
          element("span", "agent-graph-note", edgeLabel(edge.kind)));
        relationships.append(item);
      }
      section.append(element("h3", "", "Relationships"), relationships);
    }
    return section;
  }

  function renderInspector(force = false) {
    if (!definition) return;
    const selectionKey = selected ? `${selected.kind}:${selected.id}` : "none";
    const signature = JSON.stringify([
      selectionKey, execution?.id ?? "", execution?.status ?? "", execution?.definitionRevision ?? "",
      execution?.worktree?.id ?? "", execution?.worktree?.state ?? "",
      definition.agents.map((agent) => [agent.id, agent.name, agent.providerId, agent.model, agent.mode, agent.edit, agent.instructions]),
      definition.edges, definition.policies,
      execution?.agents.map((agent) => [agent.configId, agent.status, agent.attempts.length, agent.currentRunId,
        agent.conversationId, agent.error, agent.result]),
      execution?.approvals.map((approval) => [approval.id, approval.status]),
      execution?.messages.length,
    ]);
    if (!force && signature === inspectorSignature) return;
    inspectorSignature = signature;
    const children: HTMLElement[] = [];
    if (selected?.kind === "agent") {
      const selectedId = selected.id;
      const agent = definitionAgent(definition, selectedId);
      if (agent) children.push(...(execution ? executionAgentInspector(selectedId) : [
        element("h2", "", agent.name),
        ...agentForm(agent, selectedId, false),
        ...(editable() ? [button("Duplicate agent", () => duplicateAgent(selectedId)),
          button("Remove agent", () => removeAgent(selectedId))] : []),
      ]));
    } else if (selected?.kind === "edge") {
      const edge = definition.edges.find((entry) => entry.id === selected?.id);
      if (edge) children.push(...edgeInspector(edge));
    } else {
      children.push(...graphSettings());
    }
    if (execution) {
      children.push(approvalsSection(), messagesSection(), eventsSection());
    }
    if (!children.length) children.push(element("p", "agent-graph-note", "Select an agent or relationship to inspect it."));
    inspector.replaceChildren(...children);
  }

  function openRunDialog() {
    if (!definition || runDisabledReason()) {
      setError(runDisabledReason() || "This graph cannot run.");
      return;
    }
    const dialog = element("dialog", "agent-graph-dialog");
    const form = element("form", "agent-graph-dialog-form");
    form.method = "dialog";
    const heading = element("h2", "", `Run ${definition.name}`);
    form.append(heading, element("p", "agent-graph-note", "Give each agent a bounded task. Agents without a task stay unstarted and can be delegated to later."));
    const fields = new Map<string, HTMLTextAreaElement>();
    for (const agent of definition.agents) {
      const area = element("textarea", "workflow-input");
      area.rows = 3;
      area.maxLength = MAX_GRAPH_TASK;
      area.placeholder = `Task for ${agent.name}`;
      area.dataset.taskAgent = agent.id;
      fields.set(agent.id, area);
      form.append(field(agent.name, area));
    }
    const error = element("p", "workflow-error");
    error.hidden = true;
    const actions = element("div", "workflow-actions");
    const cancel = button("Cancel", () => dialog.close());
    const start = button("Start graph", () => {}, "button button-primary");
    start.type = "submit";
    actions.append(start, cancel);
    form.append(error, actions);
    dialog.append(form);
    root.append(dialog);
    dialog.addEventListener("close", () => dialog.remove());
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const tasks: Record<string, string> = {};
      for (const [agentId, area] of fields) {
        if (area.value.trim()) tasks[agentId] = area.value.trim();
      }
      if (!Object.keys(tasks).length) {
        error.hidden = false;
        error.textContent = "Choose a task for at least one agent.";
        return;
      }
      start.disabled = true;
      start.textContent = "Starting…";
      void options.api.startGraphExecution({
        graphId: definition!.id,
        definitionRevision: revision,
        tasks,
      }).then((created) => {
        dialog.close();
        execution = created;
        definition = created.definition;
        savedAgentIds = new Set(definition.agents.map((agent) => agent.id));
        selected = undefined;
        noteMessage = "Graph started. Agents that are waiting for a turn slot show as Queued.";
        errorMessage = "";
        options.onExecutionStarted(created);
        render();
      }).catch((failure) => {
        error.hidden = false;
        error.textContent = messageOf(failure);
        start.disabled = false;
        start.textContent = "Start graph";
      });
    });
    dialog.showModal();
    const first = [...fields.values()][0];
    first?.focus();
  }

  async function save() {
    if (!definition || saving || definition.legacy) return;
    saving = true;
    setError("");
    renderHeader();
    try {
      const stored = await options.api.saveAgentGraph({ definition: clone(definition), expectedRevision: revision });
      definition = stored.data;
      revision = stored.revision;
      graphId = stored.data.id;
      saved = true;
      dirty = false;
      undoStack.length = 0;
      redoStack.length = 0;
      savedAgentIds = new Set(definition.agents.map((agent) => agent.id));
      if (!layoutPersistence) {
        const storedLayout = await options.api.saveAgentGraphLayout({ layout: snapshot(), expectedRevision: 0 });
        layoutPersistence = createAgentGraphLayoutPersistence({
          api: options.api, graphId: graphId!,
          initialRevision: storedLayout.revision,
          status: (message) => setStatus(message),
          restore: (layout) => restoreLayout(layout),
        });
      } else {
        layoutPersistence.change(snapshot());
      }
      setStatus("Graph saved.");
      options.onSaved(graphId);
      render();
    } catch (error) {
      setError(messageOf(error));
    } finally {
      saving = false;
      renderHeader();
    }
  }

  async function stopExecution() {
    if (!execution) return;
    try {
      await options.api.stopGraphExecution({ executionId: execution.id });
      setNote("Stopping this graph’s owned runs. Other graphs and chats are unaffected.");
    } catch (error) {
      setError(messageOf(error));
    }
  }

  /** Removes the saved definition only; its recorded runs and every worktree stay. */
  async function deleteGraph() {
    if (!definition || !saved || !graphId || execution || definition.legacy) return;
    if (!confirm(`Delete ${definition.name} from your agent graphs? Run records and worktrees are kept.`)) return;
    const id = graphId;
    try {
      await options.api.deleteAgentGraph({ id, expectedRevision: revision });
      options.onGraphDeleted?.(id);
    } catch (error) {
      setError(messageOf(error));
    }
  }

  /** Deleting a record never stops work and never deletes the worktree it used. */
  async function deleteExecution() {
    if (!execution || executionActive(execution)) return;
    if (!confirm(`Delete this recorded run of ${execution.definition.name}? Its worktree stays on disk.`)) return;
    const id = execution.id;
    try {
      await options.api.deleteGraphExecution({ executionId: id });
      options.onDeleted?.(id);
    } catch (error) {
      setError(messageOf(error));
    }
  }

  async function retryAgent(configId: string) {
    if (!execution) return;
    try {
      applyExecution(await options.api.retryGraphAgent({ executionId: execution.id, agentId: configId }));
      setNote("Retry queued. The graph will schedule it at the next safe boundary.");
    } catch (error) {
      setError(messageOf(error));
    }
  }

  async function sendDelegation(from: string, edgeId: string, task: string) {
    if (!execution || !definition) return;
    const edge = definition.edges.find((entry) => entry.id === edgeId);
    if (!edge || (edge.kind !== "delegation" && edge.kind !== "communication")) return;
    try {
      const result = await options.api.delegateGraphTask({
        executionId: execution.id, from, to: edge.to, kind: edge.kind, task,
      });
      if (result.approval) {
        setNote("Delegation is waiting for approval.");
      } else if (result.execution) {
        applyExecution(result.execution);
        setNote(edge.kind === "delegation" ? "Task delegated." : "Message queued for the target’s next turn.");
      }
      renderInspector(true);
    } catch (error) {
      setError(messageOf(error));
    }
  }

  async function decideApproval(approvalId: string, approve: boolean) {
    if (!execution) return;
    try {
      applyExecution(await options.api.approveGraphDelegation({ executionId: execution.id, approvalId, approve }));
      setNote(approve ? "Delegation approved." : "Delegation rejected.");
    } catch (error) {
      setError(messageOf(error));
    }
  }

  async function applyAgentEdit(configId: string) {
    if (!execution) return;
    const agent = agentEdits.get(configId);
    if (!agent) return;
    try {
      applyExecution(await options.api.updateGraphAgent({ executionId: execution.id, agentId: configId, agent: clone(agent) }));
      agentEdits.delete(configId);
      setNote("Agent configuration updated for future turns.");
      renderInspector(true);
    } catch (error) {
      setError(messageOf(error));
    }
  }

  function restoreLayout(value: GraphLayout) {
    if (value.graphId !== graphId) return false;
    for (const point of value.positions) if (positions.has(point.agentId)) positions.set(point.agentId, { x: point.x, y: point.y });
    x = value.viewport.x;
    y = value.viewport.y;
    scale = value.viewport.zoom;
    restored = true;
    geometry();
    transform();
    return true;
  }

  function resetViewState() {
    selected = undefined;
    replayRevision = undefined;
    connectionSource = undefined;
    connectHint.textContent = "";
    undoStack.length = 0;
    redoStack.length = 0;
    agentEdits.clear();
    inspectorSignature = "";
    graphSignature = "";
    errorMessage = "";
    noteMessage = "";
    dirty = false;
    saving = false;
    initialized = false;
    restored = false;
    scale = 1;
    x = 40;
    y = 50;
    positions.clear();
    cards.replaceChildren();
    lines.replaceChildren();
    minimap.replaceChildren();
    cardsById.clear();
    pathsById.clear();
    minimapById.clear();
  }

  function setDefinition(next: GraphDefinition, layoutValue?: GraphLayout) {
    definition = next;
    positions.clear();
    if (layoutValue) {
      for (const point of layoutValue.positions) positions.set(point.agentId, { x: point.x, y: point.y });
      x = layoutValue.viewport.x;
      y = layoutValue.viewport.y;
      scale = layoutValue.viewport.zoom;
      restored = true;
    }
  }

  async function showGraph(id: string) {
    const wasExecution = Boolean(execution);
    if (execution) execution = undefined;
    if (!wasExecution && saved && graphId === id && definition) {
      render();
      return;
    }
    resetViewState();
    setStatus("Loading graph…");
    try {
      const stored = await options.api.readAgentGraph(id);
      if (!stored) throw new Error("This graph is no longer saved.");
      const storedLayout = await options.api.readAgentGraphLayout(id);
      graphId = id;
      revision = stored.revision;
      saved = true;
      savedAgentIds = new Set(stored.data.agents.map((agent) => agent.id));
      setDefinition(stored.data, storedLayout?.data);
      layoutPersistence = createAgentGraphLayoutPersistence({
        api: options.api, graphId: id,
        initialRevision: storedLayout?.revision ?? 0,
        status: (message) => setStatus(message),
        restore: (layout) => restoreLayout(layout),
      });
      setStatus("Layout and graph loaded.");
      render();
      title.focus();
    } catch (error) {
      setError(messageOf(error));
      subtitle.textContent = "Could not open this graph.";
    }
  }

  async function showExecution(id: string) {
    resetViewState();
    setStatus("Loading execution…");
    try {
      const stored = await options.api.readGraphExecution(id);
      if (!stored) throw new Error("This execution is no longer recorded.");
      const next = stored.data;
      let storedLayout;
      try {
        const savedGraph = await options.api.readAgentGraph(next.graphId);
        if (savedGraph) {
          savedAgentIds = new Set(savedGraph.data.agents.map((agent) => agent.id));
          storedLayout = await options.api.readAgentGraphLayout(next.graphId);
        }
      } catch {
        // A deleted graph still leaves its recorded execution readable.
      }
      execution = next;
      graphId = next.graphId;
      revision = next.definitionRevision;
      saved = Boolean(savedAgentIds);
      setDefinition(next.definition, storedLayout?.data);
      if (savedAgentIds) {
        layoutPersistence = createAgentGraphLayoutPersistence({
          api: options.api, graphId: next.graphId,
          initialRevision: storedLayout?.revision ?? 0,
          status: (message) => setStatus(message),
          restore: (layout) => restoreLayout(layout),
        });
      } else layoutPersistence = undefined;
      setStatus("Execution loaded. Recorded state is read-only unless it is still active.");
      render();
      title.focus();
    } catch (error) {
      setError(messageOf(error));
      subtitle.textContent = "Could not open this execution.";
    }
  }

  function showNew() {
    resetViewState();
    execution = undefined;
    graphId = undefined;
    revision = 0;
    saved = false;
    savedAgentIds = undefined;
    layoutPersistence = undefined;
    const available = options.connectors().filter((connector) => !connector.hidden);
    const provider = available.find((connector) => connector.status === "detected")?.id
      ?? available[0]?.id ?? "codex";
    setDefinition(blankGraph(provider as GraphAgent["providerId"]));
    selected = { kind: "agent", id: definition!.agents[0]!.id };
    dirty = true;
    setStatus("New draft. Save it before running.");
    render();
    title.focus();
  }

  function updateExecution(next: GraphExecution) {
    if (!execution || next.id !== execution.id) return;
    if (next.revision < execution.revision) return;
    execution = next;
    definition = next.definition;
    if (selected?.kind === "agent" && !definitionAgent(definition, selected.id)) selected = undefined;
    if (selected?.kind === "edge" && !definition?.edges.some((edge) => edge.id === selected?.id)) selected = undefined;
    render({ inspector: !inspectorHasFocus() });
  }

  function onFieldInput(event: Event) {
    const target = event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement)) return;
    if (!definition) return;
    if (target.dataset.graphField) {
      if (definition.legacy) return;
      const fieldName = target.dataset.graphField;
      if (fieldName === "name") {
        editUndo("graph:name");
        definition = { ...definition, name: target.value };
      } else if (fieldName === "description") {
        editUndo("graph:description");
        definition = { ...definition, description: target.value };
      } else if (fieldName === "approveDelegations" && target instanceof HTMLInputElement) {
        undoStack.push(clone(definition));
        redoStack.length = 0;
        definition = { ...definition, policies: { ...definition.policies, approveDelegations: target.checked } };
      } else if (fieldName === "maxConcurrentAgents" || fieldName === "maxTasks" || fieldName === "maxMessages") {
        const value = Number.parseInt(target.value, 10);
        if (!Number.isFinite(value)) return;
        const limits = { maxConcurrentAgents: [1, Number.MAX_SAFE_INTEGER], maxTasks: [1, 1000], maxMessages: [1, 1000] } as const;
        const [min, max] = limits[fieldName];
        editUndo(`graph:${fieldName}`);
        definition = {
          ...definition,
          policies: { ...definition.policies, [fieldName]: Math.min(max, Math.max(min, value)) },
        };
      }
      dirty = true;
      render({ inspector: false });
      return;
    }
    if (target.dataset.edgeField === "kind" && target.dataset.edgeId) {
      if (definition.legacy) return;
      const edge = definition.edges.find((entry) => entry.id === target.dataset.edgeId);
      if (!edge) return;
      const kind = target.value as GraphEdge["kind"];
      try {
        const candidate = validateGraph({
          ...definition,
          edges: definition.edges.map((entry) => entry.id === edge.id ? { ...entry, kind } : entry),
        });
        undoStack.push(clone(definition));
        redoStack.length = 0;
        definition = candidate;
        dirty = true;
        render();
      } catch (error) {
        setError(messageOf(error));
      }
      return;
    }
    const agentField = target.dataset.agentField;
    const agentId = target.dataset.agentId;
    if (agentField && agentId) {
      if (definition.legacy) return;
      const agent = definitionAgent(definition, agentId);
      if (!agent) return;
      const value = target.value;
      if (agentField === "providerId") {
        undoStack.push(clone(definition));
        redoStack.length = 0;
        const providerId = value as GraphAgent["providerId"];
        const next: GraphAgent = { ...agent, providerId, model: "", effort: "" };
        if (!isCliProvider(providerId)) {
          next.mode = "chat";
          next.edit = false;
        }
        definition = { ...definition, agents: definition.agents.map((entry) => entry.id === agentId ? next : entry) };
        dirty = true;
        editedFieldKey = undefined;
        render();
        return;
      }
      if (agentField === "mode") {
        undoStack.push(clone(definition));
        redoStack.length = 0;
        const nextMode = value === "code" ? "code" : "chat";
        const next = { ...agent, mode: nextMode, edit: nextMode === "chat" ? false : agent.edit } as GraphAgent;
        definition = { ...definition, agents: definition.agents.map((entry) => entry.id === agentId ? next : entry) };
        dirty = true;
        editedFieldKey = undefined;
        render();
        return;
      }
      editUndo(`agent:${agentId}:${agentField}`);
      const next = { ...agent } as GraphAgent;
      if (agentField === "edit" && target instanceof HTMLInputElement) next.edit = target.checked;
      else if (agentField === "timeout") {
        const seconds = Number.parseInt(value, 10);
        if (!Number.isFinite(seconds)) return;
        next.timeoutMs = Math.min(1_800_000, Math.max(30_000, seconds * 1000));
      } else if (agentField === "name") next.name = value;
      else if (agentField === "model") next.model = value;
      else if (agentField === "effort") next.effort = value;
      else if (agentField === "instructions") next.instructions = value;
      else return;
      definition = { ...definition, agents: definition.agents.map((entry) => entry.id === agentId ? next : entry) };
      dirty = true;
      render({ inspector: false });
      return;
    }
    const editField = target.dataset.editField;
    const editId = target.dataset.editId;
    if (editField && editId) {
      const agent = agentEdits.get(editId);
      if (!agent) return;
      if (editField === "providerId") {
        const providerId = target.value as GraphAgent["providerId"];
        agent.providerId = providerId;
        agent.model = "";
        agent.effort = "";
        if (!isCliProvider(providerId)) {
          agent.mode = "chat";
          agent.edit = false;
        }
        renderInspector(true);
        return;
      }
      if (editField === "mode") {
        agent.mode = target.value === "code" ? "code" : "chat";
        if (agent.mode === "chat") agent.edit = false;
        renderInspector(true);
        return;
      }
      if (editField === "edit" && target instanceof HTMLInputElement) agent.edit = target.checked;
      else if (editField === "timeout") {
        const seconds = Number.parseInt(target.value, 10);
        if (Number.isFinite(seconds)) agent.timeoutMs = Math.min(1_800_000, Math.max(30_000, seconds * 1000));
      } else if (editField === "name") agent.name = target.value;
      else if (editField === "model") agent.model = target.value;
      else if (editField === "effort") agent.effort = target.value;
      else if (editField === "instructions") agent.instructions = target.value;
      return;
    }
  }

  viewport.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest("button, [role='button'], path"))) return;
    drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, originX: x, originY: y };
    viewport.setPointerCapture(event.pointerId);
    viewport.classList.add("dragging");
  });
  viewport.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    x = drag.originX + event.clientX - drag.x;
    y = drag.originY + event.clientY - drag.y;
    transform();
  });
  const endDrag = (event: PointerEvent) => {
    if (drag?.pointer !== event.pointerId) return;
    const moved = x !== drag.originX || y !== drag.originY;
    drag = undefined;
    viewport.classList.remove("dragging");
    if (moved) layoutChanged();
  };
  viewport.addEventListener("pointerup", endDrag);
  viewport.addEventListener("pointercancel", endDrag);
  viewport.addEventListener("lostpointercapture", endDrag);
  viewport.addEventListener("wheel", (event) => {
    event.preventDefault();
    const rect = viewport.getBoundingClientRect();
    zoomAt(event.deltaY < 0 ? 1.1 : 1 / 1.1, event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });
  viewport.addEventListener("keydown", (event) => {
    if (event.target !== viewport) return;
    if (event.key === "Home") fit();
    else if (event.key === "+" || event.key === "=") zoomAt(1.25);
    else if (event.key === "-") zoomAt(0.8);
    else {
      if (event.key === "ArrowLeft") x += 40;
      else if (event.key === "ArrowRight") x -= 40;
      else if (event.key === "ArrowUp") y += 40;
      else if (event.key === "ArrowDown") y -= 40;
      else return;
      transform();
      layoutChanged();
    }
    event.preventDefault();
  });
  root.addEventListener("input", onFieldInput);
  root.addEventListener("change", onFieldInput);
  root.addEventListener("focusout", () => { editedFieldKey = undefined; });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && connectionSource) {
      cancelConnection();
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    if (event.key.toLowerCase() === "z" && !event.shiftKey) {
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select")) return;
      event.preventDefault();
      undo();
    } else if ((event.key.toLowerCase() === "z" && event.shiftKey) || event.key.toLowerCase() === "y") {
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select")) return;
      event.preventDefault();
      redo();
    }
  });
  transform();

  return {
    root,
    showNew,
    showGraph,
    showExecution,
    updateExecution,
    isDirty: () => dirty,
    flushLayout: async () => { await layoutPersistence?.flush(); },
    focus: () => title.focus(),
  };
}
