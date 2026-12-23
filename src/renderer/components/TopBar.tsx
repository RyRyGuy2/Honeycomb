import { composerControls, stopSelected } from "../composer.js";
import { freebuffChatWorktree } from "../freebuff.js";
import { panel, setPanelVisible, terminalSignal } from "../smart/terminal.js";
import { appSignal } from "../state.js";
import { chatTurns, selectedChatWorkflow, showView, workspace } from "../workspace.js";
import type { ViewName } from "../workspace.js";
import { Icon } from "./Icon.js";
import type { IconName } from "./Icon.js";

const PAGES: Array<[ViewName, string, IconName]> = [
  ["chats", "Chats", "chats"],
  ["workflows", "Workflows", "workflows"],
  ["documents", "Documents", "documents"],
  ["connectors", "Connectors", "connectors"],
  ["usage", "Usage", "usage"],
];

function TerminalToggle() {
  terminalSignal.use();
  return (
    <button type="button" id="toggle-freebuff-terminal" className="icon-button"
      title="Show Freebuff terminal panel" aria-label="Toggle Freebuff terminal panel"
      aria-controls="freebuff-terminal-dialog" aria-expanded={panel.visible} onClick={() => setPanelVisible(!panel.visible)}>
      <Icon name="terminal" />
    </button>
  );
}

/** The open chat's title and stop button, then an icon for each page. */
export function TopBar() {
  appSignal.use();
  const { stop } = composerControls();
  const { view, mode, chatId, workflowRunId } = workspace;
  const workflow = selectedChatWorkflow();
  const name = (workflow?.goal ?? workflow?.workflowName ?? chatTurns()[0]?.prompt)?.replace(/\s+/g, " ");
  const chats = view === "chats";
  return (
    <header className="topbar" data-plain={chats && !chatId && !workflowRunId}>
      <div className="topbar-chat" hidden={!chats}>
        <h1 id="chat-title" tabIndex={-1} title={name}>
          {name ?? (freebuffChatWorktree() ? "Freebuff chat" : mode === "chat" ? "New chat" : "New task")}
        </h1>
        <button type="button" id="stop-run" className="button button-small" hidden={stop.hidden} disabled={stop.disabled} onClick={() => void stopSelected()}>
          {stop.label}
        </button>
      </div>
      <nav className="page-icons" aria-label="Pages">
        {PAGES.map(([page, label, icon]) => (
          <button key={page} type="button" className="page-icon" data-view={page} data-tip={label} aria-label={label} aria-controls={page}
            aria-current={view === page ? "page" : undefined} onClick={() => showView(page)}>
            <Icon name={icon} />
          </button>
        ))}
      </nav>
      {chats && <TerminalToggle />}
    </header>
  );
}
