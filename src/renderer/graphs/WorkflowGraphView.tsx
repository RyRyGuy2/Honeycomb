import { useState } from "react";
import type { WorkflowGraph, WorkflowGraphLayout, WorkflowGraphNode } from "../../shared/workflow-graph.js";
import { createSignal } from "../signal.js";
import { GraphCanvasView, ZoomControls, createGraphCanvas } from "./canvas.js";

type Selection = { kind: "node" | "edge"; id: string } | undefined;

const STATUS_LABELS: Record<string, string> = {
  pending: "Not started", running: "Running", stopping: "Stopping", waiting: "Waiting", completed: "Completed",
  failed: "Failed", cancelled: "Stopped", skipped: "Skipped", interrupted: "Interrupted",
};

function labelStatus(status: string) {
  return STATUS_LABELS[status] ?? status;
}

function edgeTitle(kind: string) {
  return kind === "delegation" ? "Delegation" : kind === "dependency" ? "Execution order" : "Result forwarding";
}

/** State for one read-only graph. Nodes open recorded attempts; gates stay in the existing timeline. */
export function createWorkflowGraphModel(options: {
  title: string;
  hasRun: boolean;
  onBack: () => void;
  onOpen: (node: WorkflowGraphNode) => void;
  onLayoutChange: (layout: WorkflowGraphLayout) => void;
}) {
  const signal = createSignal();
  let graph: WorkflowGraph = { nodes: [], edges: [] };
  let saveStatus = "";
  let nodeSignature = "";
  const canvas = createGraphCanvas({
    onLayoutChange: () => options.onLayoutChange({
      positions: graph.nodes.map((node) => ({ agentId: node.id, ...canvas.position(node.id)! })),
      viewport: canvas.viewport(),
    }),
  });
  return {
    options,
    canvas,
    use: signal.use,
    graph: () => graph,
    saveStatus: () => saveStatus,
    canOpen: (node: WorkflowGraphNode) => Boolean(node.runId || (node.manual && options.hasRun && node.status !== "pending")),
    update(next: WorkflowGraph) {
      graph = next;
      const ids = next.nodes.map((node) => node.id);
      if (ids.join("\n") !== nodeSignature || !ids.length) {
        nodeSignature = ids.join("\n");
        canvas.setNodes(ids);
      }
      signal.changed();
    },
    restore(layout: WorkflowGraphLayout) {
      if (canvas.isTouched()) return false;
      canvas.restore(layout.positions, layout.viewport);
      return true;
    },
    setSaveStatus(message: string) {
      saveStatus = message;
      signal.changed();
    },
  };
}

export type WorkflowGraphModel = ReturnType<typeof createWorkflowGraphModel>;

function Details({ model, selected, onSelect }: { model: WorkflowGraphModel; selected: Selection; onSelect: (id: string) => void }) {
  const graph = model.graph();
  const edge = selected?.kind === "edge" ? graph.edges.find((entry) => entry.id === selected.id) : undefined;
  if (edge) {
    const from = graph.nodes.find((node) => node.id === edge.from)?.name ?? edge.from;
    const to = graph.nodes.find((node) => node.id === edge.to)?.name ?? edge.to;
    return (
      <>
        <h2>{edgeTitle(edge.kind)}</h2>
        <p className="agent-graph-detail">{`${from} → ${to}`}</p>
        <p className="agent-graph-note">
          {edge.kind === "delegation" ? "Smart assigned this worker a task."
            : edge.kind === "dependency" ? "The workflow runs these agents in order. Any review gates remain in the timeline."
              : edge.sequential ? "The next agent receives this result after the earlier step and any review gates finish."
                : "This agent receives an earlier step’s result."}
        </p>
      </>
    );
  }
  const node = selected?.kind === "node" ? graph.nodes.find((entry) => entry.id === selected.id) : undefined;
  if (!node) return (
    <>
      <h2>Agents</h2>
      <p className="agent-graph-note">
        {graph.nodes.length ? "Select an agent to inspect its configuration and activity." : "No agents have been recorded yet."}
      </p>
      <div className="agent-graph-outline">
        {graph.nodes.map((entry) => (
          <button key={entry.id} type="button" className="button button-small" onClick={() => onSelect(entry.id)}>{entry.name}</button>
        ))}
      </div>
    </>
  );
  return (
    <>
      <h2>{node.name}</h2>
      <dl className="agent-graph-facts">
        <dt>Connector</dt><dd>{node.provider}</dd>
        <dt>Model</dt><dd>{node.model || "Connector default"}</dd>
        <dt>Status</dt><dd>{labelStatus(node.status)}</dd>
      </dl>
      {node.activity && <p className="agent-graph-activity">{node.activity}</p>}
      {node.instructions && <><h3>Instructions</h3><p className="agent-graph-instructions">{node.instructions}</p></>}
      {model.canOpen(node)
        ? <button type="button" className="button button-small" data-graph-open="true" onClick={() => model.options.onOpen(node)}>
            {node.manual ? "Open Freebuff step" : "Open recorded attempt"}
          </button>
        : <p className="agent-graph-note">No recorded session is available for this agent.</p>}
    </>
  );
}

export function WorkflowGraphView({ model }: { model: WorkflowGraphModel }) {
  const [selected, setSelected] = useState<Selection>();
  const [inspector, setInspector] = useState(true);
  model.use();
  const { canvas, options } = model;
  const graph = model.graph();
  const names = new Map(graph.nodes.map((node) => [node.id, node.name]));

  function select(kind: "node" | "edge", id: string) {
    setInspector(true);
    setSelected({ kind, id });
  }

  return (
    <section className="agent-graph">
      <header className="agent-graph-header">
        <div className="agent-graph-heading">
          <h1>{options.title}</h1>
          <p>{options.hasRun ? "Live workflow graph" : "Saved workflow graph"}</p>
        </div>
        <div className="agent-graph-controls">
          <ZoomControls canvas={canvas} />
          <button type="button" className="button button-small" onClick={() => canvas.fit()}>Fit</button>
          <button type="button" className="button button-small" aria-expanded={inspector} aria-controls="agent-graph-inspector"
            onClick={() => setInspector(!inspector)}>{inspector ? "Hide inspector" : "Show inspector"}</button>
          <button type="button" className="button button-small" onClick={options.onBack}>{options.hasRun ? "Timeline" : "Workflow"}</button>
        </div>
      </header>
      <p className="agent-graph-hint">
        Drag agents to arrange them, or drag the background to pan. Use Alt + arrow keys to move a focused agent. Review gates remain in the timeline.
      </p>
      <div className={`agent-graph-layout${inspector ? "" : " inspector-hidden"}`}>
        <GraphCanvasView canvas={canvas} markerId="agent-graph-arrow" ids={graph.nodes.map((node) => node.id)}
          label="Agent graph. Use arrow keys to pan, plus and minus to zoom, and Home to fit."
          edges={graph.edges.filter((edge) => names.has(edge.from) && names.has(edge.to)).map((edge) => ({
            id: edge.id, from: edge.from, to: edge.to, kind: edge.kind,
            label: `${edgeTitle(edge.kind)}: ${names.get(edge.from)} to ${names.get(edge.to)}`,
          }))}
          onEdge={(id) => select("edge", id)}>
          {graph.nodes.map((node) => (
            <button key={node.id} type="button" className="agent-graph-node" data-status={node.status} {...canvas.nodeProps(node.id)}
              aria-label={`${node.name}, ${node.provider}, ${labelStatus(node.status)}. Select to inspect. Use Alt and arrow keys to move.`}
              aria-pressed={selected?.kind === "node" && selected.id === node.id}
              onClick={() => { if (!canvas.clickSuppressed()) select("node", node.id); }}
              onDoubleClick={() => { if (model.canOpen(node)) options.onOpen(node); }}
              onKeyDown={(event) => canvas.nudge(node.id, event)}>
              <span className="agent-graph-node-name">{node.name}</span>
              <span className="agent-graph-node-provider">{`${node.provider}${node.model ? ` · ${node.model}` : ""}`}</span>
              <span className="agent-graph-node-status">{labelStatus(node.status)}</span>
              {node.activity && <span className="agent-graph-node-activity">{node.activity}</span>}
            </button>
          ))}
        </GraphCanvasView>
        <aside id="agent-graph-inspector" className="agent-graph-inspector" aria-label="Agent inspector" hidden={!inspector}>
          <Details model={model} selected={selected} onSelect={(id) => select("node", id)} />
        </aside>
      </div>
      <p className="agent-graph-save-status" role="status">{model.saveStatus()}</p>
    </section>
  );
}
