import type {
  CliProviderId, Run, SavedWorkflow, WorkflowAgentStep, WorkflowDefinition, WorkflowGateStep, WorkflowPlanReply, WorkflowPlanRequest,
  WorkflowProviderId, WorkflowRun, WorkflowStep, WorkspaceMode,
} from "../shared/contracts.js";
import { graphTemplate } from "../shared/agent-graph.js";
import type { GraphDefinition, GraphExecution, StoredGraph } from "../shared/agent-graph.js";
import { conversationId } from "../shared/conversations.js";
import { isCliProvider, supportsWorktreeEditing } from "../shared/editing.js";
import { freeAgentNames, isEditOnlyAgent } from "../shared/free-agents.js";
import { workflowGraph } from "../shared/workflow-graph.js";
import type { WorkflowGraphNode } from "../shared/workflow-graph.js";
import { DEFAULT_GATE_REVISIONS, DEFAULT_STEP_TIMEOUT_MS, cloneWorkflow } from "../shared/workflows.js";
import { composer } from "./composer.js";
import { catalogs, refreshModels } from "./connectors.js";
import { messageOf } from "./dom.js";
import { createAgentGraphModel } from "./graphs/agent-graph.js";
import type { AgentGraphModel } from "./graphs/agent-graph.js";
import { createWorkflowGraphModel } from "./graphs/WorkflowGraphView.js";
import type { WorkflowGraphModel } from "./graphs/WorkflowGraphView.js";
import { createGraphLayoutPersistence } from "./graph-layout-persistence.js";
import { providerNames } from "./labels.js";
import { flushChanges } from "./signal.js";
import { api, app, appSignal } from "./state.js";
import {
  activeRun, chatsChanged, focusElement, isRunActive, selectChat, selectWorkspaceProject, showError, showView, switchMode, workspace,
} from "./workspace.js";

export type WorkflowView =
  | { kind: "solo" }
  | { kind: "plan" }
  | { kind: "detail"; id: string }
  | { kind: "edit"; draft: WorkflowDefinition; existing: boolean }
  | { kind: "run"; runId: string }
  | { kind: "graph"; workflowId?: string; runId?: string }
  | { kind: "attempt"; runId: string; workflowRunId: string }
  | { kind: "agent-graph"; graphId?: string; newDraft?: boolean; nonce?: number }
  | { kind: "agent-execution"; executionId: string };

interface FileIssue { file: string; error: string }
export interface PlannerTurn { prompt: string; result?: WorkflowPlanReply; error?: string }

export const workflowState = {
  view: { kind: "solo" } as WorkflowView,
  saved: [] as SavedWorkflow[],
  templates: [] as WorkflowDefinition[],
  graphTemplates: [] as GraphDefinition[],
  graphs: [] as StoredGraph<GraphDefinition>[],
  graphIssues: [] as FileIssue[],
  graphsBusy: false,
  executions: new Map<string, GraphExecution>(),
  executionIssues: [] as FileIssue[],
  busy: false,
  error: "",
  note: "",
  confirmDelete: false,
  /** Text typed for a gate or a Freebuff reply, by run and step. */
  gateFeedback: new Map<string, string>(),
  freebuffReplies: new Map<string, string>(),
  /** The open workflow graph, and the one agent graph editor. They keep their state while hidden. */
  graph: undefined as { key: string; model: WorkflowGraphModel; persistence: ReturnType<typeof createGraphLayoutPersistence>; shown: boolean } | undefined,
  agentGraph: undefined as { key: string; model: AgentGraphModel } | undefined,
};

export const planner = {
  provider: "",
  model: "",
  goal: "",
  turns: [] as PlannerTurn[],
  draft: undefined as WorkflowDefinition | undefined,
  busy: false,
  /** Replaces the status line until the next change. */
  message: "",
};

let agentDraftNonce = 0;
let stepCounter = 0;
let graphUpdate: ReturnType<typeof setTimeout> | undefined;

/** Opens a workflow page. Messages from the previous one are cleared unless they belong to it. */
function open(view: WorkflowView, keepMessages = false) {
  workflowState.view = view;
  if (!keepMessages) {
    workflowState.error = "";
    workflowState.note = "";
    workflowState.confirmDelete = false;
  }
  workflowsChanged();
}

/** Brings the graph models in line with the open page, then shows it. */
export function workflowsChanged() {
  const { view, graph } = workflowState;
  if (view.kind !== "graph" && graph) {
    graph.shown = false;
    void graph.persistence.flush();
  }
  if (view.kind === "graph") updateWorkflowGraph(view);
  else if (view.kind === "agent-graph" || view.kind === "agent-execution") updateAgentGraph(view);
  appSignal.changed();
}

export function workflowById(id: string | undefined) {
  return id ? workflowState.saved.find((entry) => entry.id === id) : undefined;
}

export function graphDefinition(view: Extract<WorkflowView, { kind: "graph" }>) {
  return (view.runId ? app.workflowRuns.get(view.runId) : undefined)?.definition ?? workflowById(view.workflowId);
}

function updateWorkflowGraph(view: Extract<WorkflowView, { kind: "graph" }>) {
  const definition = graphDefinition(view);
  if (!definition) return;
  const { runId, workflowId } = view;
  const record = runId ? app.workflowRuns.get(runId) : undefined;
  const key = runId ?? `definition:${definition.id}`;
  let viewer = workflowState.graph;
  // A layout that could not be saved is read again when the graph is reopened, not while it is on screen.
  if (viewer?.key !== key || (viewer.persistence.isFailed() && !viewer.shown)) {
    if (viewer) void viewer.persistence.flush();
    const persistence = createGraphLayoutPersistence({
      api,
      scope: runId ? { kind: "run", id: runId } : { kind: "workflow", id: definition.id },
      restore: (layout) => model.restore(layout),
      status: (message) => model.setSaveStatus(message),
    });
    const model: WorkflowGraphModel = createWorkflowGraphModel({
      title: record?.workflowName ?? definition.name,
      hasRun: Boolean(record),
      onBack: () => open(runId ? { kind: "run", runId } : workflowId ? { kind: "detail", id: workflowId } : { kind: "solo" }, true),
      onOpen: (node) => openGraphNode(node, runId),
      onLayoutChange: (layout) => persistence.change(layout),
    });
    viewer = workflowState.graph = { key, model, persistence, shown: true };
    void persistence.load();
  }
  viewer.shown = true;
  viewer.model.update(workflowGraph(definition, record, [...app.runs.values()]));
}

function updateAgentGraph(view: Extract<WorkflowView, { kind: "agent-graph" | "agent-execution" }>) {
  const key = view.kind === "agent-execution" ? `execution:${view.executionId}`
    : view.newDraft ? `agent-new:${view.nonce ?? 0}` : `agent:${view.graphId ?? ""}`;
  let viewer = workflowState.agentGraph;
  if (viewer?.key === key) return;
  if (viewer) {
    void viewer.model.flushLayout();
    viewer.key = key;
  } else {
    viewer = workflowState.agentGraph = { key, model: createAgentGraph() };
  }
  const { model } = viewer;
  if (view.kind === "agent-execution") void model.showExecution(view.executionId);
  else if (view.graphId && !view.newDraft) void model.showGraph(view.graphId);
  else model.showNew();
}

function createAgentGraph() {
  return createAgentGraphModel({
    api,
    connectors: () => app.connectors,
    folder: () => workspace.mode === "code" ? workspace.folder : undefined,
    onBack: () => {
      const { view } = workflowState;
      const execution = view.kind === "agent-execution" ? workflowState.executions.get(view.executionId) : undefined;
      open(execution ? { kind: "agent-graph", graphId: execution.graphId } : { kind: "solo" }, true);
    },
    onSaved: (graphId) => {
      void loadAgentGraphs();
      open({ kind: "agent-graph", graphId }, true);
    },
    onExecutionStarted: (execution) => {
      rememberGraphExecution(execution);
      open({ kind: "agent-execution", executionId: execution.id }, true);
    },
    onDeleted: (executionId) => {
      workflowState.executions.delete(executionId);
      open({ kind: "solo" }, true);
    },
    onGraphDeleted: (graphId) => {
      workflowState.graphs = workflowState.graphs.filter((stored) => stored.data.id !== graphId);
      open({ kind: "solo" }, true);
    },
    onOpenConversation: openGraphConversation,
  });
}

function openGraphConversation(id: string) {
  const run = [...app.runs.values()].find((entry) => conversationId(entry) === id);
  const targetMode: WorkspaceMode = run?.folder ? "code" : "chat";
  const show = () => {
    selectChat(id);
    showView("chats");
  };
  if (workspace.mode === targetMode) return show();
  if (composer.starting || workspace.switchingMode) {
    showError(new Error("Wait for the current action before opening this graph session."));
    return;
  }
  void switchMode(targetMode).then(() => { if (workspace.mode === targetMode) show(); });
}

function openGraphNode(node: WorkflowGraphNode, workflowRunId: string | undefined) {
  if (!workflowRunId) return;
  if (node.manual && node.stepId) {
    open({ kind: "run", runId: workflowRunId }, true);
    flushChanges();
    const item = [...document.querySelectorAll<HTMLElement>(`#workflow-panel [data-graph-step="${CSS.escape(node.stepId)}"]`)].at(-1);
    item?.scrollIntoView({ block: "center" });
    item?.focus({ preventScroll: true });
  } else if (node.runId) {
    open({ kind: "attempt", runId: node.runId, workflowRunId }, true);
  }
}

/** Follows a running workflow in its graph, at most a few times a second. */
export function scheduleGraphUpdate(runId: string) {
  const watching = () => workflowState.view.kind === "graph" && workflowState.view.runId === runId;
  if (graphUpdate || !watching()) return;
  graphUpdate = setTimeout(() => {
    graphUpdate = undefined;
    if (watching()) workflowsChanged();
  }, 150);
}

export function flushGraphLayout() {
  void workflowState.graph?.persistence.flush();
}

export function openSolo() {
  open({ kind: "solo" }, true);
  focusElement("solo-title");
}

export function openWorkflow(id: string) {
  open({ kind: "detail", id });
}

export function openWorkflowRun(runId: string) {
  open({ kind: "run", runId });
}

/** Opens a run's page from another view. */
export function showWorkflowRun(runId: string) {
  workflowState.view = { kind: "run", runId };
  showView("workflows");
}

export function openRunGraph(runId: string) {
  open({ kind: "graph", runId }, true);
}

export function openWorkflowGraph(workflowId: string) {
  open({ kind: "graph", workflowId }, true);
}

/** Opens a run's graph from its chat. */
export function showRunGraph(runId: string) {
  workflowState.view = { kind: "graph", runId };
  showView("workflows");
}

export function openAgentGraph(graphId: string) {
  open({ kind: "agent-graph", graphId });
}

export function openAgentExecution(executionId: string) {
  open({ kind: "agent-execution", executionId });
}

export function newAgentGraph() {
  open({ kind: "agent-graph", newDraft: true, nonce: ++agentDraftNonce });
}

function edit(draft: WorkflowDefinition, existing: boolean, focusName = false) {
  open({ kind: "edit", draft, existing });
  if (!focusName) return;
  flushChanges();
  document.querySelector<HTMLInputElement>('#workflow-panel [data-field="workflow-name"]')?.focus();
}

export function newWorkflow() {
  edit({
    id: `workflow-${crypto.randomUUID().slice(0, 8)}`, name: "New workflow", description: "", steps: [newAgentStep(1)],
  }, false, true);
}

export function editWorkflow(workflow: SavedWorkflow) {
  edit(cloneWorkflow(workflow), true);
}

export function cancelEdit(draft: WorkflowDefinition) {
  workflowState.confirmDelete = false;
  workflowState.error = "";
  const saved = workflowById(draft.id);
  open(saved ? { kind: "detail", id: saved.id } : { kind: "solo" }, true);
}

// Editing a workflow. The open draft changes in place, and nothing is saved until the user saves it.

function newStepId() {
  return `step-${crypto.randomUUID().slice(0, 8)}-${++stepCounter}`;
}

function newAgentStep(index: number): WorkflowAgentStep {
  return {
    id: newStepId(), kind: "agent", title: `Step ${index}`, providerId: "codex", model: "", effort: "", mode: "code",
    edit: false, prompt: "", inputs: [], output: "", timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  };
}

/** Drops references to steps that no longer come earlier. */
function sanitizeDraft(draft: WorkflowDefinition) {
  const earlier = new Set<string>();
  for (const [index, step] of draft.steps.entries()) {
    if (step.kind === "agent") {
      step.inputs = step.inputs.filter((id) => earlier.has(id));
    } else if (!earlier.has(step.feedbackStepId)) {
      const agents = draft.steps.slice(0, index).filter((entry) => entry.kind === "agent");
      step.feedbackStepId = agents.at(-1)?.id ?? "";
    }
    earlier.add(step.id);
  }
}

export function changeDraft(draft: WorkflowDefinition, change: Partial<Pick<WorkflowDefinition, "name" | "description">>) {
  Object.assign(draft, change);
  appSignal.changed();
}

export function changeStep<Step extends WorkflowStep>(step: Step, change: Partial<Step>) {
  Object.assign(step, change);
  appSignal.changed();
}

export function changeStepProvider(step: WorkflowAgentStep, providerId: WorkflowProviderId) {
  if (providerId === step.providerId) return;
  changeStep(step, { providerId, model: "", effort: "", ...(providerId === "freebuff" ? { mode: "chat", edit: false } : {}) });
}

export function addAgentStep(draft: WorkflowDefinition) {
  draft.steps.push(newAgentStep(draft.steps.length + 1));
  appSignal.changed();
}

export function addGateStep(draft: WorkflowDefinition) {
  const target = draft.steps.findLast((step) => step.kind === "agent");
  if (!target) return;
  const gate: WorkflowGateStep = {
    id: newStepId(), kind: "gate", title: "Review gate", feedbackStepId: target.id, maxRevisions: DEFAULT_GATE_REVISIONS,
  };
  draft.steps.push(gate);
  appSignal.changed();
}

export function moveStep(draft: WorkflowDefinition, index: number, offset: -1 | 1) {
  const next = index + offset;
  if (next < 0 || next >= draft.steps.length) return;
  const [moved] = draft.steps.splice(index, 1);
  if (moved) draft.steps.splice(next, 0, moved);
  sanitizeDraft(draft);
  appSignal.changed();
}

export function removeStep(draft: WorkflowDefinition, id: string) {
  draft.steps = draft.steps.filter((step) => step.id !== id);
  sanitizeDraft(draft);
  appSignal.changed();
}

const workflowProviders: ReadonlyArray<readonly [WorkflowProviderId, string]> = [
  ["codex", "Codex"], ["opencode", "OpenCode"], ["claude", "Claude Code"],
  ["antigravity", providerNames.antigravity], ["github-copilot", providerNames["github-copilot"]], ["freebuff", "Freebuff"],
  ...Object.entries(freeAgentNames).map(([id, name]): [WorkflowProviderId, string] => [id as WorkflowProviderId, name]),
];

export function workflowProviderOptions(current: WorkflowProviderId) {
  const options = workflowProviders.filter(([id]) =>
    id === "freebuff" || !app.connectors.some((entry) => entry.id === id && entry.hidden));
  return options.some(([id]) => id === current) ? options : [...options, [current, `${providerNames[current]} (removed)`] as const];
}

/** Loads the model suggestions the open draft offers. */
export function loadStepModels(draft: WorkflowDefinition) {
  for (const step of draft.steps) {
    if (step.kind !== "agent" || !isCliProvider(step.providerId) || catalogs[step.providerId]) continue;
    const { providerId } = step;
    if (app.connectors.some((entry) => entry.id === providerId && entry.status === "detected" && !entry.hidden)) {
      void refreshModels(providerId);
    }
  }
}

// Saved workflows and runs.

/** Runs one workflow action. Only one runs at a time, and its failure shows above the page. */
async function act(action: () => Promise<void>) {
  if (workflowState.busy) return;
  workflowState.busy = true;
  workflowState.error = "";
  appSignal.changed();
  try {
    await action();
  } catch (error) {
    workflowState.error = messageOf(error, "Honeycomb could not complete the action.");
  } finally {
    workflowState.busy = false;
    workflowsChanged();
  }
}

export async function saveWorkflow(draft: WorkflowDefinition) {
  if (!workflowState.busy) workflowState.note = "";
  await act(async () => {
    const saved = await api.saveWorkflow(JSON.parse(JSON.stringify(draft)) as WorkflowDefinition);
    workflowState.saved = [...workflowState.saved.filter((entry) => entry.id !== saved.id), saved]
      .sort((a, b) => a.name.localeCompare(b.name));
    workflowState.view = { kind: "detail", id: saved.id };
    workflowState.note = "Workflow saved in Honeycomb.";
  });
}

export async function removeWorkflow(workflow: SavedWorkflow) {
  if (workflowState.busy) return;
  if (!workflowState.confirmDelete) {
    workflowState.confirmDelete = true;
    workflowState.error = "";
    appSignal.changed();
    return;
  }
  await act(async () => {
    try {
      await api.deleteWorkflow(workflow.id);
    } finally {
      workflowState.confirmDelete = false;
    }
    workflowState.saved = workflowState.saved.filter((entry) => entry.id !== workflow.id);
    workflowState.view = { kind: "solo" };
    workflowState.note = `Deleted ${workflow.name}.`;
  });
}

export async function startWorkflow(workflow: SavedWorkflow) {
  if (!workflowState.busy) workflowState.note = "";
  await act(async () => {
    const runId = await api.startWorkflow(workflow.id);
    await loadWorkflowRuns();
    workflowState.view = { kind: "run", runId };
  });
}

export function stopWorkflowRun(record: WorkflowRun) {
  return act(() => api.stopWorkflow(record.id));
}

export function continueParkedWorkflow(record: WorkflowRun, providerId: string, model: string) {
  if (workflowState.busy) return;
  if (!isCliProvider(providerId)) {
    workflowState.error = "Choose an installed connector to continue this workflow.";
    appSignal.changed();
    return;
  }
  void act(() => api.continueWorkflow({ runId: record.id, providerId, model, effort: "" }));
}

export function setGateFeedback(key: string, text: string) {
  workflowState.gateFeedback.set(key, text);
  appSignal.changed();
}

export function decideGate(record: WorkflowRun, gate: WorkflowGateStep, decision: "approved" | "rejected") {
  const key = `${record.id}:${gate.id}`;
  const feedback = workflowState.gateFeedback.get(key)?.trim() ?? "";
  if (decision === "rejected" && !feedback) {
    workflowState.error = "Describe what should change before rejecting.";
    appSignal.changed();
    return;
  }
  void act(async () => {
    await api.decideWorkflow({ runId: record.id, decision, ...(feedback ? { feedback } : {}) });
    workflowState.gateFeedback.delete(key);
  });
}

export function setFreebuffReply(key: string, text: string) {
  workflowState.freebuffReplies.set(key, text);
  appSignal.changed();
}

export function copyFreebuffPrompt(record: WorkflowRun, stepId: string) {
  if (!workflowState.busy) workflowState.note = "";
  void act(async () => {
    await api.copyWorkflowFreebuff({ runId: record.id, stepId });
    workflowState.note = "Prompt copied. Paste it into Freebuff and send it.";
  });
}

export function submitFreebuffReply(record: WorkflowRun, stepId: string) {
  const key = `${record.id}:${stepId}`;
  if (!workflowState.busy) workflowState.note = "";
  void act(async () => {
    await api.submitWorkflowFreebuff({ runId: record.id, stepId, reply: workflowState.freebuffReplies.get(key) ?? "" });
    workflowState.freebuffReplies.delete(key);
  });
}

export function isWorkflowInProgress(run: WorkflowRun) {
  return run.status === "running" || run.status === "waiting" || run.status === "stopping";
}

export function workflowsBusy() {
  return [...app.workflowRuns.values()].some((run) => isWorkflowInProgress(run) && (run.status !== "waiting" || !run.smart));
}

export function isWaitingForFreebuff(record: WorkflowRun) {
  if (record.smart) return record.status === "waiting" && record.smart.pending?.kind === "freebuff";
  const step = record.definition.steps[record.currentIndex];
  return record.status === "waiting" && step?.kind === "agent" && step.providerId === "freebuff";
}

export function latestWorkflowTurn(record: WorkflowRun) {
  for (const step of record.steps.toReversed()) {
    const run = step.runId ? app.runs.get(step.runId) : undefined;
    if (run) return run;
  }
}

export function workflowWorktreeRun(record: WorkflowRun): Pick<Run, "worktree" | "diff"> {
  if (record.smart && record.worktree) return record;
  for (const step of record.steps.toReversed()) {
    const run = step.runId ? app.runs.get(step.runId) : undefined;
    if (run?.worktree) return run;
  }
  return record;
}

export function workflowHandoff(record: WorkflowRun): { phase?: string; reason?: string } | undefined {
  const value = (record as WorkflowRun & { handoff?: unknown }).handoff;
  if (!value || typeof value !== "object") return undefined;
  const handoff = value as { phase?: unknown; reason?: unknown };
  return {
    phase: typeof handoff.phase === "string" ? handoff.phase : undefined,
    reason: typeof handoff.reason === "string" ? handoff.reason : undefined,
  };
}

/** A non-Smart workflow waiting at an agent step with a parked route handoff. */
export function parkedStep(record: WorkflowRun): WorkflowAgentStep | undefined {
  if (record.smart || record.status !== "waiting" || isWaitingForFreebuff(record)) return undefined;
  const step = record.definition.steps[record.currentIndex];
  if (step?.kind !== "agent" || record.steps[record.currentIndex]?.status !== "waiting") return undefined;
  return workflowHandoff(record)?.phase === "parked" ? step : undefined;
}

export function parkedRouteChoices(step: WorkflowAgentStep) {
  return app.connectors.filter((entry): entry is typeof entry & { id: CliProviderId } => isCliProvider(entry.id) &&
    !entry.hidden && entry.status === "detected" && entry.id !== "freecode" &&
    (step.edit ? supportsWorktreeEditing(entry.id) : !isEditOnlyAgent(entry.id)));
}

export async function openChatWorkflow(runId: string) {
  const record = app.workflowRuns.get(runId);
  const targetMode: WorkspaceMode = record?.folder ? "code" : "chat";
  if (workspace.mode !== targetMode) {
    if (composer.starting || workspace.switchingMode) {
      showError(new Error("Wait for the current action before opening this workflow."));
      return;
    }
    await switchMode(targetMode);
    if (workspace.mode !== targetMode) return;
  }
  const path = record?.folder?.path;
  if (path && workspace.folder?.path !== path && !await selectWorkspaceProject(() => api.selectProject(path))) return;
  workspace.chatId = undefined;
  workspace.workflowRunId = runId;
  workspace.newProjectPath = workspace.mode === "code" ? path : undefined;
  workflowState.error = "";
  workflowState.note = "";
  chatsChanged();
  if (workspace.view === "chats") focusElement("chat-title");
}

export function rememberWorkflowRun(run: WorkflowRun) {
  if ((app.workflowRuns.get(run.id)?.revision ?? -1) >= run.revision) return false;
  app.workflowRuns.set(run.id, run);
  return true;
}

export async function loadWorkflowRuns() {
  try {
    for (const record of await api.listWorkflowRuns()) rememberWorkflowRun(record);
  } catch {
    // Workflow run history is optional; the timeline simply starts empty.
  }
  appSignal.changed();
}

export async function loadWorkflows() {
  try {
    workflowState.saved = await api.listWorkflows();
  } catch (error) {
    workflowState.error = messageOf(error, "Honeycomb could not complete the action.");
    workflowState.saved = [];
  }
  appSignal.changed();
}

export function rememberGraphExecution(execution: GraphExecution) {
  const current = workflowState.executions.get(execution.id);
  if (current && current.revision >= execution.revision) return false;
  workflowState.executions.set(execution.id, execution);
  return true;
}

export async function loadAgentGraphs() {
  workflowState.graphsBusy = true;
  appSignal.changed();
  try {
    const result = await api.listAgentGraphs();
    workflowState.graphs = result.graphs;
    workflowState.graphIssues = result.issues;
  } catch (error) {
    workflowState.graphs = [];
    workflowState.graphIssues = [{ file: "agent graphs", error: messageOf(error, "Honeycomb could not complete the action.") }];
  } finally {
    workflowState.graphsBusy = false;
    appSignal.changed();
  }
}

export async function loadGraphExecutions() {
  try {
    const result = await api.listGraphExecutions();
    for (const stored of result.executions) rememberGraphExecution(stored.data);
    workflowState.executionIssues = result.issues;
  } catch (error) {
    workflowState.executionIssues = [{ file: "graph executions", error: messageOf(error, "Honeycomb could not complete the action.") }];
  }
  appSignal.changed();
}

export async function loadTemplates() {
  workflowState.templates = await api.workflowTemplates().catch(() => []);
  appSignal.changed();
}

export async function loadGraphTemplates() {
  workflowState.graphTemplates = await api.graphTemplates().catch(() => []);
  appSignal.changed();
}

/** A template is copied with a fresh id, so adding it twice never overwrites a saved graph. */
export async function addGraphTemplate(template: GraphDefinition) {
  workflowState.error = "";
  workflowState.note = "";
  try {
    const stored = await api.saveAgentGraph({
      definition: graphTemplate(template, `graph-${crypto.randomUUID().slice(0, 8)}`),
      expectedRevision: 0,
    });
    workflowState.note = `Added ${stored.data.name}. Give its agents a task, then run it in a project.`;
    await loadAgentGraphs();
    workflowState.view = { kind: "agent-graph", graphId: stored.data.id };
  } catch (error) {
    workflowState.error = messageOf(error, "Honeycomb could not complete the action.");
  }
  workflowsChanged();
}

export async function addWorkflowTemplate(template: WorkflowDefinition, added: boolean) {
  workflowState.error = "";
  workflowState.note = "";
  if (!added) {
    try {
      const saved = await api.saveWorkflow(template);
      workflowState.saved = [...workflowState.saved.filter((workflow) => workflow.id !== template.id), saved];
      workflowState.note = `Added ${template.name}. Choose a project, then run it from the workflow.`;
    } catch (error) {
      workflowState.error = messageOf(error, "Honeycomb could not complete the action.");
      workflowsChanged();
      return;
    }
  }
  workflowState.view = { kind: "detail", id: template.id };
  await loadWorkflows();
  workflowsChanged();
}

export function refreshWorkflows() {
  return act(async () => {
    workflowState.saved = await api.listWorkflows();
    await loadWorkflowRuns();
    await Promise.all([loadAgentGraphs(), loadGraphExecutions(), loadGraphTemplates()]);
    workflowState.note = "Saved workflows and graphs reloaded.";
  });
}

// The workflow planner.

function isPlannerProvider(value: string): value is WorkflowPlanRequest["providerId"] {
  return isCliProvider(value) || value.startsWith("chat:");
}

export function plannerProviders() {
  return app.connectors.filter((connector) => connector.status === "detected" && !connector.hidden && !connector.editOnly && isPlannerProvider(connector.id));
}

/** The planner's connector and model, which fall back when the chosen one is no longer available. */
export function plannerRoute() {
  const providers = plannerProviders();
  const provider = (providers.find((connector) => connector.id === planner.provider) ?? providers[0])?.id;
  const models = provider ? catalogs[provider]?.models.filter((entry) => entry.available) ?? [] : [];
  return { providers, provider, models, model: models.some((entry) => entry.id === planner.model) ? planner.model : "" };
}

export function loadPlannerModels() {
  const { provider } = plannerRoute();
  if (provider && !catalogs[provider]) void refreshModels(provider);
}

export function activePlannerRun() {
  return [...app.runs.values()].find((run) => run.workflowPlanner && isRunActive(run));
}

export function changePlanner(change: Partial<Pick<typeof planner, "provider" | "model" | "goal">>) {
  Object.assign(planner, change);
  if (change.provider !== undefined) planner.model = "";
  planner.message = "";
  appSignal.changed();
}

export function openPlanner() {
  workflowState.view = { kind: "plan" };
  showView("workflows");
  focusElement("workflow-plan-goal");
}

export const MAX_PLAN_GOAL = 2_000;

export async function submitPlan() {
  const { provider: providerId, model } = plannerRoute();
  const prompt = planner.goal.trim();
  if (planner.busy || !providerId || !isPlannerProvider(providerId) || !prompt) return;
  if (prompt.length > MAX_PLAN_GOAL) {
    planner.message = `Keep the goal to ${MAX_PLAN_GOAL.toLocaleString()} characters.`;
    appSignal.changed();
    return;
  }
  const turn: PlannerTurn = { prompt };
  const history = planner.turns.flatMap((earlier) => earlier.result && !earlier.result.failed
    ? [{ prompt: earlier.prompt, reply: earlier.result.reply }] : []).slice(-2);
  planner.turns.push(turn);
  planner.goal = "";
  planner.message = "";
  planner.busy = true;
  appSignal.changed();
  try {
    turn.result = await api.planWorkflow({ providerId, model, prompt, previous: planner.draft, history });
    planner.draft = turn.result.workflow ?? planner.draft;
  } catch (error) {
    turn.error = messageOf(error, "Could not generate a workflow.");
  } finally {
    planner.busy = false;
    appSignal.changed();
    if (workflowState.view.kind === "plan" && workspace.view === "workflows") focusElement("workflow-plan-goal");
  }
}

export function editPlan() {
  if (planner.draft && !planner.busy) edit(cloneWorkflow(planner.draft), Boolean(workflowById(planner.draft.id)), true);
}

export function newPlan() {
  if (planner.busy) return;
  planner.draft = undefined;
  planner.turns = [];
  changePlanner({ goal: "" });
  focusElement("workflow-plan-goal");
}

export function stopPlanner() {
  const run = activeRun();
  if (!run?.workflowPlanner || run.workflowRunId) return;
  void api.stopRun(run.id).catch((error) => {
    planner.message = messageOf(error, "Could not stop the planner.");
    appSignal.changed();
  });
}
