import type { Run, WorkflowDefinition, WorkflowRun, WorkflowStepRun } from "./contracts.js";

export interface WorkflowGraphScope {
  kind: "workflow" | "run";
  id: string;
}

export interface WorkflowGraphLayout {
  positions: Array<{ agentId: string; x: number; y: number }>;
  viewport: { x: number; y: number; zoom: number };
}

export interface WorkflowGraphNode {
  id: string;
  name: string;
  provider: string;
  model: string;
  status: string;
  activity: string;
  instructions: string;
  runId?: string;
  stepId?: string;
  manual: boolean;
}

export interface WorkflowGraph {
  nodes: WorkflowGraphNode[];
  edges: Array<{ id: string; from: string; to: string; kind: "delegation" | "result-forwarding" | "dependency"; sequential?: boolean }>;
}

const providerLabels: Record<string, string> = {
  codex: "Codex", opencode: "OpenCode", claude: "Claude Code", freebuff: "Freebuff",
  antigravity: "Google Antigravity", "github-copilot": "GitHub Copilot",
  kilo: "Kilo Code", kiro: "Kiro CLI", codebuddy: "CodeBuddy Code", junie: "Junie CLI",
  cline: "Cline CLI",
  darce: "Darce", cursor: "Cursor / Grok Build", devin: "Devin CLI",
  vibe: "Mistral Vibe", omi: "Omi CLI", alysis: "Alysis Code", clixad: "Clixad", hermes: "Hermes Agent", nous: "Nous Portal via Hermes",
};

function latestActivity(run: Run | undefined, state: WorkflowStepRun | undefined) {
  if (state?.detail) return state.detail;
  if (!run) return state?.status === "waiting" ? "Waiting for a manual reply" : "";
  const events = [...run.events].reverse();
  const event = events.find((entry) => entry.type === "error" || entry.type === "tool_call" || entry.type === "tool_result" || entry.type === "notice");
  return event && "text" in event ? event.text.split("\n", 1)[0] ?? "" : "";
}

function hasRecording(run: Run | undefined): run is Run {
  return Boolean(run && (run.prompt?.trim() || run.events.length));
}

/** Project only relationships and sessions that Honeycomb actually recorded. */
export function workflowGraph(definition: WorkflowDefinition, record?: WorkflowRun, history: readonly Run[] = []): WorkflowGraph {
  const byId = new Map(history.map((run) => [run.id, run]));
  const steps = definition.steps.filter((step) => step.kind === "agent");
  const nodes: WorkflowGraphNode[] = steps.map((step) => {
    const state = record?.steps.find((entry) => entry.stepId === step.id);
    const run = state?.runId ? byId.get(state.runId) : undefined;
    return { id: step.id, name: step.title, provider: providerLabels[step.providerId] ?? step.providerId, model: step.model,
      status: state?.status ?? "pending", activity: latestActivity(run, state), instructions: step.prompt,
      ...(hasRecording(run) ? { runId: run.id } : {}), stepId: step.id, manual: step.providerId === "freebuff" };
  });
  const ids = new Set(nodes.map((node) => node.id));
  const edges: WorkflowGraph["edges"] = [];
  for (const step of steps) for (const input of step.inputs) {
    if (ids.has(input)) edges.push({ id: `input-${edges.length}`, from: input, to: step.id, kind: "result-forwarding" });
  }
  if (!record?.smart) {
    for (let index = 1; index < steps.length; index++) {
      const from = steps[index - 1]!.id;
      const to = steps[index]!.id;
      const input = edges.find((edge) => edge.from === from && edge.to === to);
      if (input) input.sequential = true;
      else edges.push({ id: `sequence-${index}`, from, to, kind: "dependency", sequential: true });
    }
  }
  if (record?.smart) {
    const coordinators = history.filter((run) => run.workflowRunId === record.id && run.workflowPlanner)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const latest = coordinators.at(-1);
    if (latest) {
      let coordinatorId = "smart-coordinator";
      while (ids.has(coordinatorId)) coordinatorId += "-parent";
      nodes.unshift({ id: coordinatorId, name: "Smart coordinator", provider: latest.providerName, model: latest.model ?? "",
        status: latest.status, activity: latestActivity(latest, undefined), instructions: "Coordinates this Smart workflow.",
        ...(hasRecording(latest) ? { runId: latest.id } : {}), manual: false });
      for (const node of nodes.slice(1)) edges.push({ id: `delegation-${node.id}`, from: coordinatorId, to: node.id, kind: "delegation" });
    }
  }
  return { nodes, edges };
}
