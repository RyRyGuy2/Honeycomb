import { leftColumnsWidth } from "../layout.js";
import type { FreebuffTerminalEvent } from "../../shared/contracts.js";
import { errorText } from "../dom.js";
import { createSignal, flushChanges } from "../signal.js";
import { api, app } from "../state.js";

interface TerminalInstance {
  options: { fontSize?: number };
  open(container: HTMLElement): void;
  focus(): void;
  dispose(): void;
  resize(cols: number, rows: number): void;
  write(data: string): void;
  onData(callback: (data: string) => void): void;
  onKey(callback: (event: { key: string; domEvent: KeyboardEvent }) => void): void;
}

export interface TerminalSession {
  id: string;
  runId: string;
  stepId?: string;
  taskKey: string;
  model: string;
  view: TerminalInstance;
  /** Set while the session's tab panel is on the page. */
  screen: HTMLElement | null;
  status: string;
  stage: "model" | "task";
  closed: boolean;
  hiddenTab: boolean;
  cols: number;
  rows: number;
}

export const terminalSignal = createSignal();
export const panel = {
  visible: false,
  width: 480,
  sessions: [] as TerminalSession[],
  current: undefined as TerminalSession | undefined,
};
let opening = false;
let earlyEvents: FreebuffTerminalEvent[] = [];
let fontSize = 14;

/** Drops impossible widths: the chat keeps some room next to the sidebar. */
export function setPanelWidth(width: number) {
  const maximum = Math.max(180, window.innerWidth - leftColumnsWidth() - 220);
  panel.width = Math.round(Math.max(Math.min(280, maximum), Math.min(maximum, width)));
  terminalSignal.changed();
  fitCurrent();
}

export function resizeTerminal(session: TerminalSession) {
  const { screen } = session;
  if (!screen || screen.hidden || !panel.visible) return;
  const xterm = screen.querySelector<HTMLElement>(".xterm-screen");
  if (!xterm) return;
  const cellWidth = xterm.clientWidth / session.cols;
  const cellHeight = xterm.clientHeight / session.rows;
  if (!cellWidth || !cellHeight) return;
  const cols = Math.max(20, Math.min(240, Math.floor((screen.clientWidth - 16) / cellWidth)));
  const rows = Math.max(5, Math.min(100, Math.floor((screen.clientHeight - 16) / cellHeight)));
  if (cols === session.cols && rows === session.rows) return;
  session.cols = cols;
  session.rows = rows;
  session.view.resize(cols, rows);
  if (!session.closed) void api.resizeFreebuffTerminal({ id: session.id, cols, rows }).catch(() => undefined);
}

function fitCurrent() {
  requestAnimationFrame(() => { if (panel.current) resizeTerminal(panel.current); });
}

function sessionPending(session: TerminalSession) {
  if (session.closed) return false;
  const run = app.workflowRuns.get(session.runId);
  if (!run) return true;
  if (run.status !== "waiting") return false;
  if (session.stepId) return run.steps.some((step) => step.stepId === session.stepId && step.status === "waiting");
  return run.smart?.pending?.kind === "freebuff" && run.smart.pending.stepId === session.taskKey;
}

export function setPanelVisible(visible: boolean) {
  if (!visible && (opening || panel.sessions.some(sessionPending))) {
    window.alert("A Freebuff handoff is still active. Keep the panel visible while it runs; you can minimize Honeycomb.");
    return;
  }
  panel.visible = visible;
  if (visible) setPanelWidth(panel.width);
  else terminalSignal.changed();
}

export function selectTerminal(session: TerminalSession, focus = true) {
  session.hiddenTab = false;
  panel.current = session;
  setPanelVisible(true);
  if (!focus) return;
  flushChanges();
  session.view.focus();
}

export async function closeTab(session: TerminalSession) {
  try {
    await api.closeFreebuffTerminal(session.id);
  } catch (error) {
    window.alert(errorText(error));
    return;
  }
  session.closed = true;
  session.hiddenTab = true;
  if (panel.current === session) panel.current = panel.sessions.find((item) => !item.hiddenTab);
  terminalSignal.changed();
  fitCurrent();
}

function setStatus(session: TerminalSession, status: string) {
  session.status = status;
  terminalSignal.changed();
}

export function changeFontSize(delta: number) {
  fontSize = Math.max(10, Math.min(24, fontSize + delta));
  for (const session of panel.sessions) session.view.options.fontSize = fontSize;
  fitCurrent();
}

export async function copyToFreebuff(item: "model" | "task") {
  const session = panel.current;
  if (!session) return;
  try {
    if (!session.stepId) await api.copySmartFreebuff({ runId: session.runId, item });
    else if (item === "task") await api.copyWorkflowFreebuff({ runId: session.runId, stepId: session.stepId });
    else await api.copyFreebuffModel();
    session.stage = item;
    setStatus(session, item === "model" ? "/model copied." : "Task copied.");
    if (panel.current === session) session.view.focus();
  } catch (error) {
    setStatus(session, errorText(error));
  }
}

export async function setTaskTimer(active: boolean) {
  const session = panel.current;
  if (!session) return;
  try {
    await api.freebuffUsageTimer({ runId: session.runId, stepId: session.stepId, active });
    setStatus(session, active ? "Task timer running. Pause it when Freebuff stops working." : "Task timer paused.");
  } catch (error) {
    setStatus(session, errorText(error));
  }
}

function receive(event: FreebuffTerminalEvent) {
  const session = panel.sessions.find((item) => item.id === event.id);
  if (!session) {
    if (opening && earlyEvents.length < 100) earlyEvents.push(event);
    return;
  }
  if (event.data) session.view.write(event.data);
  if (event.state === "copied") {
    session.status = "Task copied. Select the model, then paste and send the task.";
    session.stage = "task";
  }
  if (event.state === "clipboard-error") session.status = "Could not copy automatically. Use Copy task.";
  if (event.state === "history-unavailable") session.status = "Multiple sessions share this folder. Paste the completed reply manually.";
  if (event.state === "reply") session.status = "Completed saved reply sent to the workflow.";
  if (event.state === "closed") {
    session.closed = true;
    session.status = "Freebuff exited. Use the manual reply field if needed.";
  }
  if (event.state) terminalSignal.changed();
}

/** Opens Freebuff for a workflow step, or for a Smart run's pending handoff. */
export async function openTerminal(target: { runId: string; model: string; stepId?: string; smartStepId?: string }) {
  const { runId, model, stepId } = target;
  const taskKey = stepId ?? target.smartStepId ?? "smart";
  const existing = panel.sessions.find((item) => item.runId === runId && item.taskKey === taskKey && !item.closed);
  if (existing) {
    selectTerminal(existing);
    return;
  }
  if (opening) throw new Error("Wait for the Freebuff session to open.");
  const { Terminal } = window as Window & { Terminal?: new (options: object) => TerminalInstance };
  if (!Terminal) throw new Error("The Freebuff terminal could not load. Use the manual handoff.");
  const view = new Terminal({ cols: 90, rows: 24, fontSize, cursorBlink: true, allowProposedApi: false });
  opening = true;
  try {
    const id = stepId ? await api.openWorkflowFreebuff({ runId, stepId }) : await api.openSmartFreebuff(runId);
    const session: TerminalSession = {
      id, runId, stepId, taskKey, model, view, screen: null, status: "/model copied.", stage: "model",
      closed: false, hiddenTab: false, cols: 90, rows: 24,
    };
    let enter = false;
    view.onKey(({ domEvent, key }) => { enter = domEvent.key === "Enter" && key === "\r"; });
    view.onData((data) => {
      const submitted = enter && data === "\r";
      enter = false;
      void api.freebuffTerminalInput({ id, data, enter: submitted }).catch((error) => setStatus(session, errorText(error)));
    });
    panel.sessions = [...panel.sessions, session];
    selectTerminal(session);
    for (const event of earlyEvents) receive(event);
  } catch (error) {
    view.dispose();
    throw error;
  } finally {
    opening = false;
    earlyEvents = [];
  }
}

api.onFreebuffTerminal(receive);
window.addEventListener("resize", () => setPanelWidth(panel.width));
