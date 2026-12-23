import { useLayoutEffect, useRef } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode } from "react";
import { createSignal } from "../signal.js";
import { CARD_HEIGHT, CARD_WIDTH, graphBounds, graphEdgePath, placeGraphNodes } from "../workflow-graph.js";
import type { GraphPoint } from "../workflow-graph.js";

const ARROWS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];

export interface CanvasViewport { x: number; y: number; zoom: number }

function clamp(value: number) {
  return Math.max(-1_000_000, Math.min(1_000_000, value));
}

/**
 * Card positions, pan and zoom for one graph. It lives outside the components, so leaving a graph
 * and returning keeps the view exactly where it was.
 */
export function createGraphCanvas(options: {
  onLayoutChange: () => void;
  /** Lets the owner keep the default view instead of fitting a newly opened graph. */
  canAutoFit?: () => boolean;
}) {
  const signal = createSignal();
  let positions = new Map<string, GraphPoint>();
  let ids: string[] = [];
  let x = 40;
  let y = 50;
  let scale = 1;
  let initialized = false;
  let restored = false;
  let touched = false;
  let fitPending = false;
  let viewport: HTMLElement | null = null;
  let drag: { pointer: number; x: number; y: number; originX: number; originY: number } | undefined;
  let nodeDrag: { pointer: number; id: string; x: number; y: number; originX: number; originY: number; moved: boolean } | undefined;
  let suppressClick = false;

  function layoutChanged() {
    touched = true;
    options.onLayoutChange();
  }

  function move(nextX: number, nextY: number) {
    x = clamp(nextX);
    y = clamp(nextY);
    signal.changed();
  }

  function bounds() {
    return graphBounds(ids.flatMap((id) => positions.get(id) ?? []));
  }

  function zoomAt(factor: number, cx = (viewport?.clientWidth ?? 0) / 2, cy = (viewport?.clientHeight ?? 0) / 2) {
    const next = Math.min(2, Math.max(0.15, scale * factor));
    const nextX = cx - (cx - x) * next / scale;
    const nextY = cy - (cy - y) * next / scale;
    scale = next;
    move(nextX, nextY);
    layoutChanged();
  }

  function fit(save = true) {
    if (!viewport) return;
    const { x: left, y: top, width, height } = bounds();
    scale = Math.min(1, Math.max(0.15, Math.min((viewport.clientWidth - 80) / width, (viewport.clientHeight - 70) / height)));
    move(Math.max(24, (viewport.clientWidth - width * scale) / 2) - left * scale,
      Math.max(35, (viewport.clientHeight - height * scale) / 2) - top * scale);
    if (save) layoutChanged();
  }

  /** Fits a newly opened graph once it is on screen, unless its view was restored or already changed. */
  function autoFit() {
    if (!fitPending || !viewport?.clientWidth) return;
    fitPending = false;
    if (!restored && !touched && (options.canAutoFit?.() ?? true)) fit(false);
  }

  function setPosition(id: string, point: GraphPoint) {
    positions.set(id, { x: clamp(point.x), y: clamp(point.y) });
    signal.changed();
  }

  function finishNodeDrag(event: PointerEvent, id: string) {
    if (!nodeDrag || nodeDrag.pointer !== event.pointerId || nodeDrag.id !== id) return;
    const { moved } = nodeDrag;
    nodeDrag = undefined;
    if (!moved) return;
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0);
    layoutChanged();
  }

  function endPan(event: PointerEvent) {
    if (drag?.pointer !== event.pointerId) return;
    const moved = x !== drag.originX || y !== drag.originY;
    drag = undefined;
    signal.changed();
    if (moved) layoutChanged();
  }

  return {
    use: signal.use,
    zoomAt,
    fit,
    bounds,
    position: (id: string) => positions.get(id),
    positions: () => [...positions].map(([agentId, point]) => ({ agentId, ...point })),
    viewport: (): CanvasViewport => ({ x, y, zoom: scale }),
    transform: () => `translate(${x}px, ${y}px) scale(${scale})`,
    zoomLabel: () => `${Math.round(scale * 100)}%`,
    dragging: () => Boolean(drag),
    clickSuppressed: () => suppressClick,
    isTouched: () => touched,

    /** Keeps known cards in place and finds room for new ones. The first graph shown is fitted. */
    setNodes(next: readonly string[]) {
      ids = [...next];
      positions = placeGraphNodes(ids, positions);
      if (nodeDrag && !ids.includes(nodeDrag.id)) nodeDrag = undefined;
      if (!initialized) {
        initialized = true;
        fitPending = true;
        requestAnimationFrame(autoFit);
      }
      signal.changed();
    },
    /** Applies a saved layout. Only cards that exist are moved. */
    restore(points: ReadonlyArray<GraphPoint & { agentId: string }>, view: CanvasViewport) {
      for (const point of points) if (positions.has(point.agentId)) positions.set(point.agentId, { x: point.x, y: point.y });
      scale = view.zoom;
      restored = true;
      move(view.x, view.y);
    },
    /** Starts over for another graph, optionally from its saved layout. */
    reset(points: ReadonlyArray<GraphPoint & { agentId: string }> = [], view?: CanvasViewport) {
      ids = [];
      positions = new Map(points.map((point) => [point.agentId, { x: point.x, y: point.y }]));
      scale = view?.zoom ?? 1;
      initialized = false;
      restored = Boolean(view);
      touched = false;
      drag = undefined;
      nodeDrag = undefined;
      move(view?.x ?? 40, view?.y ?? 50);
    },
    arrange(points: ReadonlyMap<string, GraphPoint>) {
      for (const [id, point] of points) positions.set(id, point);
      signal.changed();
      layoutChanged();
    },
    /** Alt with an arrow key moves a focused card. */
    nudge(id: string, event: KeyboardEvent) {
      const point = positions.get(id);
      if (!point || !event.altKey || !ARROWS.includes(event.key)) return;
      const step = event.shiftKey ? 50 : 10;
      event.preventDefault();
      setPosition(id, {
        x: point.x + (event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0),
        y: point.y + (event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0),
      });
      layoutChanged();
    },

    /** Placement and drag handlers for one card. */
    nodeProps(id: string) {
      const point = positions.get(id);
      const style: CSSProperties = point ? { left: point.x, top: point.y } : {};
      return {
        style,
        onPointerDown(event: PointerEvent<HTMLElement>) {
          if (event.button !== 0 || (event.target instanceof Element && event.target.closest("[data-connect]"))) return;
          const origin = positions.get(id);
          if (!origin) return;
          nodeDrag = { pointer: event.pointerId, id, x: event.clientX, y: event.clientY, originX: origin.x, originY: origin.y, moved: false };
          event.currentTarget.setPointerCapture(event.pointerId);
        },
        onPointerMove(event: PointerEvent<HTMLElement>) {
          if (!nodeDrag || nodeDrag.pointer !== event.pointerId || nodeDrag.id !== id) return;
          const dx = event.clientX - nodeDrag.x;
          const dy = event.clientY - nodeDrag.y;
          if (!nodeDrag.moved && Math.hypot(dx, dy) < 4) return;
          nodeDrag.moved = true;
          setPosition(id, { x: nodeDrag.originX + dx / scale, y: nodeDrag.originY + dy / scale });
        },
        onPointerUp: (event: PointerEvent) => finishNodeDrag(event, id),
        onPointerCancel: (event: PointerEvent) => finishNodeDrag(event, id),
        onLostPointerCapture: (event: PointerEvent) => finishNodeDrag(event, id),
      };
    },

    /** Background panning and keyboard control for the viewport element. */
    viewportProps: {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        if (event.button !== 0 || (event.target instanceof Element && event.target.closest("button, [role='button'], path"))) return;
        drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, originX: x, originY: y };
        event.currentTarget.setPointerCapture(event.pointerId);
        signal.changed();
      },
      onPointerMove(event: PointerEvent) {
        if (!drag || event.pointerId !== drag.pointer) return;
        move(drag.originX + event.clientX - drag.x, drag.originY + event.clientY - drag.y);
      },
      onPointerUp: endPan,
      onPointerCancel: endPan,
      onLostPointerCapture: endPan,
      onKeyDown(event: KeyboardEvent) {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Home") fit();
        else if (event.key === "+" || event.key === "=") zoomAt(1.25);
        else if (event.key === "-") zoomAt(0.8);
        else if (ARROWS.includes(event.key)) {
          move(x + (event.key === "ArrowLeft" ? 40 : event.key === "ArrowRight" ? -40 : 0),
            y + (event.key === "ArrowUp" ? 40 : event.key === "ArrowDown" ? -40 : 0));
          layoutChanged();
        } else return;
        event.preventDefault();
      },
    },
    /** React listens for wheel passively, so zooming needs its own listener to stop the page scrolling. */
    attach(node: HTMLElement) {
      viewport = node;
      requestAnimationFrame(autoFit);
      const onWheel = (event: WheelEvent) => {
        event.preventDefault();
        const rect = node.getBoundingClientRect();
        zoomAt(event.deltaY < 0 ? 1.1 : 1 / 1.1, event.clientX - rect.left, event.clientY - rect.top);
      };
      node.addEventListener("wheel", onWheel, { passive: false });
      return () => {
        node.removeEventListener("wheel", onWheel);
        if (viewport === node) viewport = null;
      };
    },
  };
}

export type GraphCanvas = ReturnType<typeof createGraphCanvas>;

export interface CanvasEdge { id: string; from: string; to: string; kind: string; label: string; title?: string }

export function GraphCanvasView({ canvas, label, markerId, ids, edges, onEdge, children }: {
  canvas: GraphCanvas;
  label: string;
  markerId: string;
  ids: readonly string[];
  edges: readonly CanvasEdge[];
  onEdge: (id: string) => void;
  children: ReactNode;
}) {
  const node = useRef<HTMLDivElement>(null);
  canvas.use();
  useLayoutEffect(() => canvas.attach(node.current!), [canvas]);
  const frame = canvas.bounds();
  const viewBox = `${frame.x} ${frame.y} ${frame.width} ${frame.height}`;
  return (
    <div ref={node} className={`agent-graph-viewport${canvas.dragging() ? " dragging" : ""}`} tabIndex={0} aria-label={label} {...canvas.viewportProps}>
      <div className="agent-graph-world" style={{ transform: canvas.transform() }}>
        <svg className="agent-graph-lines" width={frame.width} height={frame.height} viewBox={viewBox} style={{ left: frame.x, top: frame.y }}>
          <defs>
            <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
            </marker>
          </defs>
          {edges.map((edge) => {
            const from = canvas.position(edge.from);
            const to = canvas.position(edge.to);
            return (
              <path key={edge.id} className={`agent-graph-edge ${edge.kind}`} markerEnd={`url(#${markerId})`} tabIndex={0} role="button"
                aria-label={edge.label} d={from && to ? graphEdgePath(from, to) : undefined}
                onClick={() => onEdge(edge.id)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  onEdge(edge.id);
                }}>
                {edge.title && <title>{edge.title}</title>}
              </path>
            );
          })}
        </svg>
        <div className="agent-graph-cards">{children}</div>
      </div>
      <svg className="agent-graph-minimap" aria-hidden="true" viewBox={viewBox}>
        {ids.map((id) => {
          const point = canvas.position(id);
          return <rect key={id} width={CARD_WIDTH} height={CARD_HEIGHT} rx="12" x={point?.x} y={point?.y} />;
        })}
      </svg>
    </div>
  );
}

/** Zoom buttons shared by both graph toolbars. */
export function ZoomControls({ canvas }: { canvas: GraphCanvas }) {
  canvas.use();
  return (
    <>
      <button type="button" className="button button-small" aria-label="Zoom out" onClick={() => canvas.zoomAt(0.8)}>−</button>
      <span className="agent-graph-zoom">{canvas.zoomLabel()}</span>
      <button type="button" className="button button-small" aria-label="Zoom in" onClick={() => canvas.zoomAt(1.25)}>+</button>
    </>
  );
}
