import { useLayoutEffect, useRef } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import {
  changeFontSize, closeTab, copyToFreebuff, panel, resizeTerminal, selectTerminal, setPanelVisible, setPanelWidth, setTaskTimer, terminalSignal,
} from "../smart/terminal.js";
import type { TerminalSession } from "../smart/terminal.js";

function ResizeHandle() {
  const drag = useRef<{ x: number; width: number }>(undefined);
  const end = () => { drag.current = undefined; };

  function onKeyDown(event: KeyboardEvent) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    setPanelWidth(event.key === "Home" ? 0 : event.key === "End" ? window.innerWidth : panel.width + (event.key === "ArrowLeft" ? 24 : -24));
  }

  return (
    <div id="terminal-resize-handle" className="terminal-resize-handle" role="separator" aria-orientation="vertical"
      aria-label="Resize Freebuff terminal panel" aria-valuenow={panel.width} aria-valuetext={`${panel.width} pixels`} tabIndex={0}
      title="Drag to resize · Arrow keys to adjust" onKeyDown={onKeyDown}
      onPointerDown={(event: PointerEvent<HTMLElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        drag.current = { x: event.clientX, width: panel.width };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => { if (drag.current) setPanelWidth(drag.current.width + drag.current.x - event.clientX); }}
      onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} />
  );
}

function SessionTab({ session, visible }: { session: TerminalSession; visible: readonly TerminalSession[] }) {
  const number = panel.sessions.indexOf(session) + 1;
  const selected = session === panel.current;

  function onKeyDown(event: KeyboardEvent) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? visible.length - 1
      : (visible.indexOf(session) + (event.key === "ArrowRight" ? 1 : -1) + visible.length) % visible.length;
    const target = visible[next];
    if (!target) return;
    selectTerminal(target, false);
    document.getElementById(`freebuff-tab-${target.id}`)?.focus();
  }

  return (
    <span className="freebuff-terminal-tab" role="presentation">
      <button type="button" id={`freebuff-tab-${session.id}`} className="button" role="tab" aria-selected={selected}
        aria-controls={`freebuff-screen-${session.id}`} tabIndex={selected ? 0 : -1} onClick={() => selectTerminal(session)} onKeyDown={onKeyDown}>
        {`Session ${number}`}
      </button>
      <button type="button" className="button freebuff-terminal-tab-close" aria-label={`Close session ${number} tab`} onClick={() => void closeTab(session)}>×</button>
    </span>
  );
}

/** The terminal draws inside this element itself; React only owns the element. */
function TerminalScreen({ session }: { session: TerminalSession }) {
  const node = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const screen = node.current!;
    session.screen = screen;
    session.view.open(screen);
    const observer = new ResizeObserver(() => resizeTerminal(session));
    observer.observe(screen);
    return () => observer.disconnect();
  }, [session]);
  return (
    <div ref={node} id={`freebuff-screen-${session.id}`} className="freebuff-terminal-screen" role="tabpanel"
      aria-labelledby={`freebuff-tab-${session.id}`} hidden={session !== panel.current || session.hiddenTab} />
  );
}

export function FreebuffPanel() {
  terminalSignal.use();
  const { current, sessions, visible, width } = panel;
  const tabs = sessions.filter((session) => !session.hiddenTab);
  const closed = sessions.filter((session) => session.hiddenTab);
  const copyDisabled = !current || current.closed;

  useLayoutEffect(() => { document.body.classList.toggle("has-freebuff", visible); }, [visible]);
  useLayoutEffect(() => { document.body.style.setProperty("--freebuff-panel-width", `${width}px`); }, [width]);

  return (
    <aside id="freebuff-terminal-dialog" className="freebuff-terminal-dialog" aria-labelledby="freebuff-terminal-title" hidden={!visible}>
      <ResizeHandle />
      <div className="terminal-panel-header">
        <h2 id="freebuff-terminal-title">Freebuff sessions</h2>
        <button type="button" id="terminal-panel-close" className="button button-small" aria-label="Hide Freebuff terminal panel"
          title="Hide terminal panel" onClick={() => setPanelVisible(false)}>×</button>
      </div>
      <div id="freebuff-terminal-tabs" className="freebuff-terminal-tabs" role="tablist" aria-label="Freebuff sessions">
        {tabs.map((session) => <SessionTab key={session.id} session={session} visible={tabs} />)}
      </div>
      <div className="terminal-panel-tools">
        <label className="visually-hidden" htmlFor="terminal-reopen">Reopen a closed session tab</label>
        <select id="terminal-reopen" className="composer-select" aria-label="Reopen a closed session tab" disabled={!closed.length} value=""
          onChange={(event) => {
            const session = sessions.find((item) => item.id === event.target.value);
            if (session) selectTerminal(session);
          }}>
          <option value="">{closed.length ? "Reopen a session…" : "No closed tabs"}</option>
          {closed.map((session) => <option key={session.id} value={session.id}>{`Session ${sessions.indexOf(session) + 1}`}</option>)}
        </select>
        <button type="button" id="terminal-font-smaller" className="button button-small" title="Smaller terminal text"
          aria-label="Smaller terminal text" onClick={() => changeFontSize(-1)}>A−</button>
        <button type="button" id="terminal-font-larger" className="button button-small" title="Larger terminal text"
          aria-label="Larger terminal text" onClick={() => changeFontSize(1)}>A+</button>
      </div>
      <p id="freebuff-terminal-instructions" className="connector-note">
        {current ? `Recommended model: ${current.model || "Freebuff default"}.` : "No open session. Start a Freebuff handoff or reopen a closed tab."}
      </p>
      <details className="terminal-help">
        <summary>Handoff instructions</summary>
        <p className="connector-note">Keep active sessions visible. You can minimize Honeycomb.</p>
        <ol className="handoff-steps" aria-label="Freebuff handoff steps">
          <li id="terminal-step-model" aria-current={current?.stage === "model" ? "step" : undefined}>
            Paste <code>/model</code> into Freebuff and press Enter.
          </li>
          <li id="terminal-step-task" aria-current={current?.stage === "task" ? "step" : undefined}>
            Choose a model. Then paste the copied task and press Enter.
          </li>
          <li>Wait for a completed reply. Honeycomb checks saved public replies; paste it manually if needed.</li>
        </ol>
      </details>
      <div id="freebuff-terminal-screens">
        {sessions.map((session) => <TerminalScreen key={session.id} session={session} />)}
      </div>
      <p id="freebuff-terminal-status" className="chat-status" role="status">{current?.status}</p>
      <div className="workflow-actions">
        <button type="button" className="button" id="terminal-copy-model" disabled={copyDisabled} onClick={() => void copyToFreebuff("model")}>Copy /model</button>
        <button type="button" className="button" id="terminal-copy-task" disabled={copyDisabled} onClick={() => void copyToFreebuff("task")}>Copy task</button>
        <button type="button" className="button" id="terminal-start-timer" onClick={() => void setTaskTimer(true)}>Start task timer</button>
        <button type="button" className="button" id="terminal-pause-timer" onClick={() => void setTaskTimer(false)}>Pause task timer</button>
      </div>
    </aside>
  );
}
