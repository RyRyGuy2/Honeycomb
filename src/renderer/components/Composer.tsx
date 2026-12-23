import { useEffect } from "react";
import type { KeyboardEvent } from "react";
import { conversationContext } from "../../shared/conversations.js";
import {
  TIMEOUTS, composer, composerControls, isNavigationBlocked, loadComposerChoices, promptSignal, removeFreebuffContext, removeKeys, setContinuous,
  setEditAccess, setTimeLimit, submitPrompt, toggleSmart, typePrompt,
} from "../composer.js";
import { contextLabel } from "../labels.js";
import { appSignal } from "../state.js";
import { browseForProject, chatTurns, isRunActive, selectedChatWorkflow, startProjectChat, workspace } from "../workspace.js";
import { isWorkflowInProgress } from "../workflows.js";
import { Icon } from "./Icon.js";
import { ConnectorSelect, ModelMenu } from "./ModelMenu.js";

const BROWSE = "Browse for a folder…";

function ProjectBar() {
  const { mode, projects, newProjectPath } = workspace;
  const project = chatTurns()[0]?.folder;
  return (
    <div id="composer-project-bar" className="composer-project-bar" hidden={mode !== "code"}>
      <Icon name="folder" />
      <label className="visually-hidden" htmlFor="composer-project-picker">Project for this chat</label>
      <select id="composer-project-picker" className="composer-project-picker" hidden={Boolean(project)} title={newProjectPath ?? ""}
        disabled={isNavigationBlocked()} value={newProjectPath ?? ""}
        onChange={(event) => { void (event.target.value === BROWSE ? browseForProject() : startProjectChat(event.target.value)); }}>
        <option value="" disabled>Choose a project</option>
        {projects.map((entry) => (
          <option key={entry.path} value={entry.path}>
            {projects.some((other) => other !== entry && other.name === entry.name) ? entry.path : entry.name}
          </option>
        ))}
        <option value={BROWSE} data-browse="true">{BROWSE}</option>
      </select>
      <span id="composer-project" className="composer-project" title={project?.path} hidden={!project}>{project?.name}</span>
    </div>
  );
}

function useMenuDismissal() {
  useEffect(() => {
    const openMenus = () => document.querySelectorAll<HTMLDetailsElement>(".composer-menu[open], .mode-menu[open]");
    function closeOutside(event: MouseEvent) {
      for (const menu of openMenus()) if (event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    }
    function closeOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape") return;
      for (const menu of openMenus()) {
        menu.open = false;
        menu.querySelector<HTMLElement>("summary")?.focus();
      }
    }
    document.addEventListener("click", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("click", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, []);
}

type Controls = ReturnType<typeof composerControls>;

function ContinuousFields({ controls }: { controls: Controls }) {
  const { on, acceptance, milestones, attempts } = composer.continuous;
  const { busy } = controls;
  return (
    <div id="composer-continuous-control" hidden={controls.continuousHidden}>
      <label className="connector-note" htmlFor="continuous-job">
        <input type="checkbox" id="continuous-job" disabled={busy} checked={on} onChange={(event) => setContinuous({ on: event.target.checked })} />
        {" "}Continue across milestones
      </label>
      <label htmlFor="continuous-acceptance">Acceptance criteria</label>
      <textarea id="continuous-acceptance" className="workflow-input" rows={2} maxLength={2000} disabled={busy}
        placeholder="What must be true before this job can finish? Defaults to the prompt."
        value={acceptance} onChange={(event) => setContinuous({ acceptance: event.target.value })} />
      <label htmlFor="continuous-milestones">Milestones, one per line (optional)</label>
      <textarea id="continuous-milestones" className="workflow-input" rows={2} maxLength={1500} disabled={busy}
        placeholder="Each milestone is implemented, reviewed, then the next begins."
        value={milestones} onChange={(event) => setContinuous({ milestones: event.target.value })} />
      <label htmlFor="continuous-attempts">Worker attempt budget</label>
      <input id="continuous-attempts" className="connector-input" type="number" min="1" max="200" disabled={busy}
        value={attempts} onChange={(event) => setContinuous({ attempts: event.target.value })} />
      <p className="connector-note">
        Keeps working until the acceptance criteria are reviewed, the budget is spent, or a blocker needs you. Ordinary Smart jobs stay single-cycle.
      </p>
    </div>
  );
}

function SettingsMenu({ controls }: { controls: Controls }) {
  const { busy, canEdit, editing } = controls;
  return (
    <details className="composer-menu" id="composer-settings-menu">
      <summary id="composer-settings-summary" title="Chat settings" aria-label={`Chat settings: ${controls.settingsSummary}`}><Icon name="plus" /></summary>
      <div className="composer-menu-panel" aria-label="Chat settings">
        <button type="button" id="smart-mode" className="button button-small" aria-pressed={composer.smart} disabled={busy} onClick={toggleSmart}>Smart</button>
        <div id="composer-access" hidden={controls.accessHidden}>
          <label className="visually-hidden" htmlFor="project-access">Project access</label>
          <select id="project-access" className="composer-select" disabled={busy} value={editing ? "edit" : "review"}
            title={canEdit ? "Choose whether to review or edit in a separate Git worktree." : "This connector supports read-only review in Honeycomb."}
            onChange={(event) => setEditAccess(event.target.value === "edit" && canEdit)}>
            <option value="review">Read-only</option>
            <option value="edit" id="project-access-edit" disabled={!canEdit}>Edit in worktree</option>
          </select>
        </div>
        <ContinuousFields controls={controls} />
        <div id="composer-timeout-control" hidden={controls.timeoutHidden}>
          <label htmlFor="run-timeout">Run time limit</label>
          <select id="run-timeout" className="composer-select" disabled={busy} value={controls.timeout} onChange={(event) => setTimeLimit(event.target.value)}>
            {TIMEOUTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <p className="connector-note">Stops the agent when time is up. Worktree changes stay available for review.</p>
        </div>
      </div>
    </details>
  );
}

function onPromptKey(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key !== "Enter" || event.nativeEvent.isComposing || event.altKey || event.metaKey) return;
  const field = event.currentTarget;
  if (event.ctrlKey) {
    event.preventDefault();
    const { selectionStart, selectionEnd, value, maxLength } = field;
    if (maxLength >= 0 && value.length - (selectionEnd - selectionStart) >= maxLength) return;
    field.setRangeText("\n", selectionStart, selectionEnd, "end");
    typePrompt(field.value);
    return;
  }
  if (event.shiftKey) return;
  event.preventDefault();
  if (!event.repeat) submitPrompt();
}

export function Composer() {
  appSignal.use();
  promptSignal.use();
  useEffect(loadComposerChoices);
  useMenuDismissal();
  const controls = composerControls();
  const { context } = controls;
  const workflow = selectedChatWorkflow();
  const turns = chatTurns();
  const finished = turns.filter((turn) => !isRunActive(turn));
  return (
    <div id="composer-area" className="composer-area" hidden={Boolean(workflow && !workflow.smart && isWorkflowInProgress(workflow))}>
      {composer.foundKey && (
        <div id="key-warning" className="key-warning" role="alert">
          <p><strong>This message contains {composer.foundKey}.</strong> It would be sent to the AI provider and saved in this chat.</p>
          <button type="button" id="remove-key" className="button button-small button-primary" onClick={removeKeys}>Remove it</button>
          <button type="button" id="send-key" className="button button-small" onClick={() => submitPrompt(true)}>Send anyway</button>
        </div>
      )}
      <form id="composer" className="composer" onSubmit={(event) => { event.preventDefault(); submitPrompt(); }}>
        <SettingsMenu controls={controls} />
        <label className="visually-hidden" htmlFor="prompt">Message</label>
        <textarea id="prompt" rows={1} maxLength={8000} aria-describedby="composer-context"
          placeholder={turns.length ? "Ask a follow-up" : workspace.mode === "chat" ? "Ask a question" : "Ask about your project"}
          value={composer.prompt} onChange={(event) => typePrompt(event.target.value)} onKeyDown={onPromptKey} />
        <ConnectorSelect controls={controls} />
        <ModelMenu controls={controls} />
        <button type="submit" id="run-task" className="send-button" title={controls.sendLabel} disabled={controls.runDisabled}>
          <span id="send-label" className="visually-hidden">{controls.sendLabel}</span>
          <Icon name="send" />
        </button>
      </form>
      <div className="composer-foot">
        <ProjectBar />
        <span id="composer-settings-label">{controls.settingsSummary}</span>
        <p id="composer-context" className="composer-context">
          <span id="composer-context-status" hidden={!finished.length} title="Earlier prompts, replies, and recorded tool calls may be included in the next message.">
            {finished.length > 0 && contextLabel(conversationContext(finished).summary)}
          </span>
          {" "}
          <span id="composer-freebuff-status" hidden={context.hidden}>{context.label}</span>
          {" "}
          <button id="remove-freebuff-context" type="button" hidden={!context.removable} disabled={controls.busy} onClick={removeFreebuffContext}>
            Remove Freebuff attachment
          </button>
          {" "}
          <span className="composer-hint">Shift+Enter for a new line</span>
        </p>
      </div>
      <p id="chat-status" className="chat-status" role="status" aria-live="polite" data-error={Boolean(composer.error)}>{controls.message}</p>
    </div>
  );
}
