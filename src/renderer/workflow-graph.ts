import type { WorkflowGraph, WorkflowGraphLayout, WorkflowGraphNode } from "../shared/workflow-graph.js";

const SVG = "http://www.w3.org/2000/svg";
const CARD_WIDTH = 220;
const CARD_HEIGHT = 110;
const GAP = 100;
const ROW_GAP = 80;

function dimensions(count: number) {
  const columns = Math.max(1, count <= 4 ? count : Math.min(5, Math.ceil(Math.sqrt(count))));
  const rows = Math.max(1, Math.ceil(count / columns));
  return { columns, width: Math.min(count || 1, columns) * (CARD_WIDTH + GAP) - GAP,
    height: rows * (CARD_HEIGHT + ROW_GAP) - ROW_GAP };
}

function position(index: number, columns: number) {
  return { x: (index % columns) * (CARD_WIDTH + GAP), y: Math.floor(index / columns) * (CARD_HEIGHT + ROW_GAP) };
}

/** Keep existing positions and place newly observed agents in unoccupied slots. */
export function placeGraphNodes(ids: readonly string[], previous: ReadonlyMap<string, { x: number; y: number }>) {
  const allowed = new Set(ids);
  const result = new Map([...previous].filter(([id]) => allowed.has(id)));
  const { columns } = dimensions(ids.length);
  ids.forEach((id, index) => {
    if (result.has(id)) return;
    let slot = index;
    let point = position(slot, columns);
    while ([...result.values()].some((other) => point.x < other.x + CARD_WIDTH && point.x + CARD_WIDTH > other.x &&
        point.y < other.y + CARD_HEIGHT && point.y + CARD_HEIGHT > other.y)) point = position(++slot, columns);
    result.set(id, point);
  });
  return result;
}

function clamp(value: number) {
  return Math.max(-1_000_000, Math.min(1_000_000, value));
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(label: string, action: () => void) {
  const result = element("button", "button button-small", label);
  result.type = "button";
  result.addEventListener("click", action);
  return result;
}

/** Read-only view. Nodes open recorded attempts; gates stay in the existing timeline. */
export function createWorkflowGraphView(options: {
  title: string;
  hasRun: boolean;
  onBack: () => void;
  onOpen: (node: WorkflowGraphNode) => void;
  onLayoutChange: (layout: WorkflowGraphLayout) => void;
}) {
  const root = element("section", "agent-graph");
  const header = element("header", "agent-graph-header");
  const heading = element("div", "agent-graph-heading");
  heading.append(element("h1", "", options.title), element("p", "", options.hasRun ? "Live workflow graph" : "Saved workflow graph"));
  const controls = element("div", "agent-graph-controls");
  const zoomLabel = element("span", "agent-graph-zoom");
  const zoomOut = button("−", () => zoomAt(0.8));
  const zoomIn = button("+", () => zoomAt(1.25));
  const inspectorToggle = button("Hide inspector", () => setInspector(Boolean(inspector.hidden)));
  zoomOut.setAttribute("aria-label", "Zoom out");
  zoomIn.setAttribute("aria-label", "Zoom in");
  inspectorToggle.setAttribute("aria-expanded", "true");
  inspectorToggle.setAttribute("aria-controls", "agent-graph-inspector");
  controls.append(zoomOut, zoomLabel, zoomIn, button("Fit", () => fit()), inspectorToggle,
    button(options.hasRun ? "Timeline" : "Workflow", options.onBack));
  header.append(heading, controls);
  const hint = element("p", "agent-graph-hint", "Drag agents to arrange them, or drag the background to pan. Use Alt + arrow keys to move a focused agent. Review gates remain in the timeline.");
  const layout = element("div", "agent-graph-layout");
  const viewport = element("div", "agent-graph-viewport");
  viewport.tabIndex = 0;
  viewport.setAttribute("aria-label", "Agent graph. Use arrow keys to pan, plus and minus to zoom, and Home to fit.");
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
  inspector.id = "agent-graph-inspector";
  inspector.setAttribute("aria-label", "Agent inspector");
  layout.append(viewport, inspector);
  const saveStatus = element("p", "agent-graph-save-status");
  saveStatus.setAttribute("role", "status");
  root.append(header, hint, layout, saveStatus);

  let graph: WorkflowGraph = { nodes: [], edges: [] };
  let selected: { kind: "node" | "edge"; id: string } | undefined;
  let scale = 1;
  let x = 40;
  let y = 50;
  let signature = "";
  let detailsSignature = "";
  let initialized = false;
  let restored = false;
  let dirty = false;
  let drag: { pointer: number; x: number; y: number; originX: number; originY: number } | undefined;
  let nodeDrag: { pointer: number; id: string; x: number; y: number; originX: number; originY: number; moved: boolean } | undefined;
  let suppressClick = false;
  const cardsById = new Map<string, HTMLButtonElement>();
  const positions = new Map<string, { x: number; y: number }>();
  const pathsById = new Map<string, SVGPathElement>();
  const minimapById = new Map<string, SVGRectElement>();

  function snapshot(): WorkflowGraphLayout {
    return { positions: graph.nodes.map((node) => ({ agentId: node.id, ...positions.get(node.id)! })),
      viewport: { x, y, zoom: scale } };
  }

  function changed() {
    dirty = true;
    options.onLayoutChange(snapshot());
  }

  function bounds() {
    const points = graph.nodes.flatMap((node) => {
      const point = positions.get(node.id);
      return point ? [point] : [];
    });
    if (!points.length) return { x: 0, y: 0, width: CARD_WIDTH, height: CARD_HEIGHT };
    const left = Math.min(...points.map((point) => point.x));
    const top = Math.min(...points.map((point) => point.y));
    return { x: left, y: top, width: Math.max(...points.map((point) => point.x + CARD_WIDTH)) - left,
      height: Math.max(...points.map((point) => point.y + CARD_HEIGHT)) - top };
  }

  function geometry() {
    const frame = bounds();
    lines.style.left = `${frame.x}px`;
    lines.style.top = `${frame.y}px`;
    lines.setAttribute("width", String(frame.width));
    lines.setAttribute("height", String(frame.height));
    lines.setAttribute("viewBox", `${frame.x} ${frame.y} ${frame.width} ${frame.height}`);
    minimap.setAttribute("viewBox", `${frame.x} ${frame.y} ${frame.width} ${frame.height}`);
    for (const node of graph.nodes) {
      const point = positions.get(node.id);
      const card = cardsById.get(node.id);
      const mini = minimapById.get(node.id);
      if (!point || !card || !mini) continue;
      card.style.left = `${point.x}px`;
      card.style.top = `${point.y}px`;
      mini.setAttribute("x", String(point.x));
      mini.setAttribute("y", String(point.y));
    }
    for (const edge of graph.edges) {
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

  function setInspector(show: boolean) {
    inspector.hidden = !show;
    layout.classList.toggle("inspector-hidden", !show);
    inspectorToggle.textContent = show ? "Hide inspector" : "Show inspector";
    inspectorToggle.setAttribute("aria-expanded", String(show));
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
    changed();
  }

  function fit(save = true) {
    const { x: left, y: top, width, height } = bounds();
    scale = Math.min(1, Math.max(0.15, Math.min((viewport.clientWidth - 80) / width, (viewport.clientHeight - 70) / height)));
    x = Math.max(24, (viewport.clientWidth - width * scale) / 2) - left * scale;
    y = Math.max(35, (viewport.clientHeight - height * scale) / 2) - top * scale;
    transform();
    if (save) changed();
  }

  function details() {
    const focusAction = inspector.contains(document.activeElement) && document.activeElement instanceof HTMLButtonElement &&
      document.activeElement.dataset.graphOpen === "true";
    if (selected?.kind === "edge") {
      const edge = graph.edges.find((entry) => entry.id === selected?.id);
      if (edge) {
        const from = graph.nodes.find((node) => node.id === edge.from)?.name ?? edge.from;
        const to = graph.nodes.find((node) => node.id === edge.to)?.name ?? edge.to;
        const current = JSON.stringify([selected, edge, from, to]);
        if (current === detailsSignature) return;
        detailsSignature = current;
        const title = edge.kind === "delegation" ? "Delegation" : edge.kind === "dependency" ? "Execution order" : "Result forwarding";
        const description = edge.kind === "delegation" ? "Smart assigned this worker a task."
          : edge.kind === "dependency" ? "The workflow runs these agents in order. Any review gates remain in the timeline."
            : edge.sequential ? "The next agent receives this result after the earlier step and any review gates finish."
              : "This agent receives an earlier step’s result.";
        inspector.replaceChildren(element("h2", "", title),
          element("p", "agent-graph-detail", `${from} → ${to}`),
          element("p", "agent-graph-note", description));
        return;
      }
    }
    const node = selected?.kind === "node" ? graph.nodes.find((entry) => entry.id === selected?.id) : undefined;
    if (!node) {
      const current = JSON.stringify(["outline", graph.nodes.map((entry) => [entry.id, entry.name])]);
      if (current === detailsSignature) return;
      detailsSignature = current;
      const list = element("div", "agent-graph-outline");
      for (const entry of graph.nodes) list.append(button(entry.name, () => selectNode(entry.id)));
      inspector.replaceChildren(element("h2", "", "Agents"), element("p", "agent-graph-note", graph.nodes.length
        ? "Select an agent to inspect its configuration and activity." : "No agents have been recorded yet."), list);
      return;
    }
    const current = JSON.stringify([selected, node]);
    if (current === detailsSignature) return;
    detailsSignature = current;
    const info = element("dl", "agent-graph-facts");
    for (const [label, value] of [["Connector", node.provider], ["Model", node.model || "Connector default"], ["Status", labelStatus(node.status)]]) {
      info.append(element("dt", "", label), element("dd", "", value));
    }
    const children: HTMLElement[] = [element("h2", "", node.name), info];
    if (node.activity) children.push(element("p", "agent-graph-activity", node.activity));
    if (node.instructions) children.push(element("h3", "", "Instructions"), element("p", "agent-graph-instructions", node.instructions));
    if (node.runId || (node.manual && options.hasRun && node.status !== "pending")) {
      const open = button(node.manual ? "Open Freebuff step" : "Open recorded attempt", () => options.onOpen(node));
      open.dataset.graphOpen = "true";
      children.push(open);
    } else children.push(element("p", "agent-graph-note", "No recorded session is available for this agent."));
    inspector.replaceChildren(...children);
    if (focusAction) inspector.querySelector<HTMLButtonElement>("[data-graph-open]")?.focus({ preventScroll: true });
  }

  function selectNode(id: string) {
    setInspector(true);
    selected = { kind: "node", id };
    for (const [key, card] of cardsById) card.setAttribute("aria-pressed", String(key === id));
    details();
  }

  function labelStatus(status: string) {
    return ({ pending: "Not started", running: "Running", stopping: "Stopping", waiting: "Waiting", completed: "Completed",
      failed: "Failed", cancelled: "Stopped", skipped: "Skipped", interrupted: "Interrupted" } as Record<string, string>)[status] ?? status;
  }

  function update(next: WorkflowGraph) {
    graph = next;
    const nextSignature = JSON.stringify([next.nodes.map((node) => node.id), next.edges]);
    if (signature !== nextSignature) {
      signature = nextSignature;
      cardsById.clear();
      pathsById.clear();
      minimapById.clear();
      cards.replaceChildren();
      lines.replaceChildren();
      minimap.replaceChildren();
      const updatedPositions = placeGraphNodes(next.nodes.map((node) => node.id), positions);
      positions.clear();
      for (const [id, point] of updatedPositions) positions.set(id, point);
      const interruptedDrag = nodeDrag?.moved;
      nodeDrag = undefined;
      const definitions = document.createElementNS(SVG, "defs");
      const marker = document.createElementNS(SVG, "marker");
      marker.setAttribute("id", "agent-graph-arrow");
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
      for (const edge of next.edges) {
        const from = next.nodes.findIndex((node) => node.id === edge.from);
        const to = next.nodes.findIndex((node) => node.id === edge.to);
        if (from < 0 || to < 0) continue;
        const path = document.createElementNS(SVG, "path");
        path.setAttribute("class", `agent-graph-edge ${edge.kind}`);
        path.setAttribute("marker-end", "url(#agent-graph-arrow)");
        path.setAttribute("tabindex", "0");
        path.setAttribute("role", "button");
        const label = edge.kind === "delegation" ? "Delegation" : edge.kind === "dependency" ? "Execution order" : "Result forwarding";
        path.setAttribute("aria-label", `${label}: ${next.nodes[from]!.name} to ${next.nodes[to]!.name}`);
        const select = () => { setInspector(true); selected = { kind: "edge", id: edge.id }; details(); };
        path.addEventListener("click", select);
        path.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(); } });
        pathsById.set(edge.id, path);
        lines.append(path);
      }
      next.nodes.forEach((node) => {
        const card = element("button", "agent-graph-node");
        card.type = "button";
        card.setAttribute("aria-label", `${node.name}. Select to inspect. Use Alt and arrow keys to move.`);
        card.setAttribute("aria-pressed", "false");
        card.addEventListener("click", () => { if (!suppressClick) selectNode(node.id); });
        card.addEventListener("dblclick", () => {
          const current = graph.nodes.find((entry) => entry.id === node.id);
          if (current && (current.runId || (current.manual && options.hasRun && current.status !== "pending"))) options.onOpen(current);
        });
        cardsById.set(node.id, card);
        cards.append(card);
        const mini = document.createElementNS(SVG, "rect");
        mini.setAttribute("width", String(CARD_WIDTH));
        mini.setAttribute("height", String(CARD_HEIGHT));
        mini.setAttribute("rx", "12");
        minimapById.set(node.id, mini);
        minimap.append(mini);
        card.addEventListener("pointerdown", (event) => {
          if (event.button !== 0) return;
          const point = positions.get(node.id);
          if (!point) return;
          nodeDrag = { pointer: event.pointerId, id: node.id, x: event.clientX, y: event.clientY,
            originX: point.x, originY: point.y, moved: false };
          card.setPointerCapture(event.pointerId);
        });
        card.addEventListener("pointermove", (event) => {
          if (!nodeDrag || nodeDrag.pointer !== event.pointerId || nodeDrag.id !== node.id) return;
          const dx = event.clientX - nodeDrag.x;
          const dy = event.clientY - nodeDrag.y;
          if (!nodeDrag.moved && Math.hypot(dx, dy) < 4) return;
          nodeDrag.moved = true;
          positions.set(node.id, { x: clamp(nodeDrag.originX + dx / scale), y: clamp(nodeDrag.originY + dy / scale) });
          geometry();
        });
        const finishDrag = (event: PointerEvent) => {
          if (!nodeDrag || nodeDrag.pointer !== event.pointerId || nodeDrag.id !== node.id) return;
          const moved = nodeDrag.moved;
          nodeDrag = undefined;
          if (moved) {
            suppressClick = true;
            setTimeout(() => { suppressClick = false; }, 0);
            changed();
          }
        };
        card.addEventListener("pointerup", finishDrag);
        card.addEventListener("pointercancel", finishDrag);
        card.addEventListener("lostpointercapture", finishDrag);
        card.addEventListener("keydown", (event) => {
          if (!event.altKey || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
          const point = positions.get(node.id);
          if (!point) return;
          const step = event.shiftKey ? 50 : 10;
          positions.set(node.id, { x: clamp(point.x + (event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0)),
            y: clamp(point.y + (event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0)) });
          event.preventDefault();
          geometry();
          changed();
        });
      });
      geometry();
      if (interruptedDrag) changed();
      if (!initialized) {
        initialized = true;
        requestAnimationFrame(() => { if (!restored && !dirty) fit(false); });
      }
    }
    for (const node of next.nodes) {
      const card = cardsById.get(node.id);
      if (!card) continue;
      card.dataset.status = node.status;
      card.setAttribute("aria-label", `${node.name}, ${node.provider}, ${labelStatus(node.status)}. Select to inspect. Use Alt and arrow keys to move.`);
      card.setAttribute("aria-pressed", String(selected?.kind === "node" && selected.id === node.id));
      card.replaceChildren(element("span", "agent-graph-node-name", node.name),
        element("span", "agent-graph-node-provider", `${node.provider}${node.model ? ` · ${node.model}` : ""}`),
        element("span", "agent-graph-node-status", labelStatus(node.status)),
        ...(node.activity ? [element("span", "agent-graph-node-activity", node.activity)] : []));
    }
    details();
  }

  viewport.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest("button, path"))) return;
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
    if (moved) changed();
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
      changed();
    }
    event.preventDefault();
  });
  transform();
  return {
    root,
    update,
    restore(layout: WorkflowGraphLayout) {
      if (dirty) return false;
      for (const point of layout.positions) if (positions.has(point.agentId)) {
        positions.set(point.agentId, { x: point.x, y: point.y });
      }
      x = layout.viewport.x;
      y = layout.viewport.y;
      scale = layout.viewport.zoom;
      restored = true;
      geometry();
      transform();
      return true;
    },
    setSaveStatus(message: string) { saveStatus.textContent = message; },
  };
}
