import { useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import type { ProjectFolder, SidebarMenuRequest, WorkflowRun } from "../../shared/contracts.js";
import { runMode } from "../../shared/conversations.js";
import { isNavigationBlocked } from "../composer.js";
import { statusLabels, workflowStatusLabels } from "../labels.js";
import { api, app, appSignal } from "../state.js";
import {
  addProject, chatHistory, chatTurns, generalChats, isRunActive, selectChat, selectWorkspaceProject, showSidebarMenu, showView, startProjectChat, workspace,
} from "../workspace.js";
import type { ChatSummary } from "../workspace.js";
import { isWaitingForFreebuff, openChatWorkflow } from "../workflows.js";
import { WorkflowStatusIcon } from "./Feed.js";
import { Icon } from "./Icon.js";

function toggle(set: Set<string>, value: string) {
  if (!set.delete(value)) set.add(value);
  appSignal.changed();
}

/** A sidebar entry with its own menu, opened by right-click, the menu key, or Shift+F10. */
function MenuButton({ className, title, current, state, target, id, onClick, children }: {
  className: string; title: string; current: boolean; state?: string; target: SidebarMenuRequest["target"]; id: string;
  onClick: () => void; children: ReactNode;
}) {
  function openMenu(event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>, x: number, y: number) {
    event.preventDefault();
    void showSidebarMenu({ target, id, x: Math.round(x), y: Math.round(y) }, event.currentTarget);
  }
  return (
    <button type="button" className={className} title={title} aria-current={current || undefined} aria-haspopup="menu" data-state={state}
      onClick={onClick} onContextMenu={(event) => openMenu(event, event.clientX, event.clientY)}
      onKeyDown={(event) => {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        const { left, bottom } = event.currentTarget.getBoundingClientRect();
        openMenu(event, left, bottom);
      }}>
      {children}
    </button>
  );
}

/** One line, like a title. The connector, turns and status are in its tooltip and read aloud. */
function ChatEntry({ chat }: { chat: ChatSummary }) {
  const { id, first, latest, count } = chat;
  const running = chatTurns(id).find(isRunActive);
  const state = running ? "running" : workspace.unread.has(id) ? "unread" : undefined;
  const status = running ? statusLabels[running.status] : state ? "New reply" : statusLabels[latest.status];
  const meta = `${first.providerName} · ${count} ${count === 1 ? "turn" : "turns"} · ${status}`;
  const path = runMode(first) === "code" ? first.folder?.path : undefined;
  return (
    <MenuButton className="history-item" title={`${first.prompt}\n${meta}`} state={state} target="chat" id={id}
      current={workspace.view === "chats" && id === workspace.chatId && !workspace.workflowRunId}
      onClick={() => {
        showView("chats");
        if (path) void selectWorkspaceProject(() => api.selectProject(path), { chatId: id });
        else selectChat(id);
      }}>
      <span className="history-name">{first.prompt.replace(/\s+/g, " ")}</span>
      <span className="visually-hidden">{meta}</span>
      {state && <span className="history-dot" />}
    </MenuButton>
  );
}

function WorkflowEntry({ run }: { run: WorkflowRun }) {
  const status = isWaitingForFreebuff(run) ? "Waiting for Freebuff" : workflowStatusLabels[run.status];
  const name = run.goal?.replace(/\s+/g, " ") ?? run.workflowName;
  const meta = `${run.workflowName} · ${status}`;
  return (
    <MenuButton className="history-item" title={`${name}\n${meta}`} current={workspace.view === "chats" && run.id === workspace.workflowRunId}
      target="workflow" id={run.id} onClick={() => { showView("chats"); void openChatWorkflow(run.id); }}>
      <span className="history-name">{name}</span>
      <span className="visually-hidden">{meta}</span>
      <WorkflowStatusIcon status={run.status} />
    </MenuButton>
  );
}

function workflowRunsFor(path: string | undefined) {
  return [...app.workflowRuns.values()].filter((run) => run.folder?.path === path).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** The current project's workflow runs, next to the open conversation. */
export function WorkflowHistory() {
  const runs = workflowRunsFor(workspace.mode === "code" ? workspace.folder?.path : undefined);
  return (
    <section id="chat-workflow-history" className="sidebar-section" aria-labelledby="chat-workflow-history-title" hidden={!runs.length}>
      <h3 id="chat-workflow-history-title">Workflow runs</h3>
      <div id="chat-workflow-list" className="run-list">
        {runs.map((run) => (
          <MenuButton key={run.id} className="history-item workflow-chat-history-item" title={run.goal ?? run.workflowName}
            current={run.id === workspace.workflowRunId} target="workflow" id={run.id} onClick={() => void openChatWorkflow(run.id)}>
            <span className="workflow-chat-history-text">
              <span className="history-name">{run.goal?.replace(/\s+/g, " ") ?? run.workflowName}</span>
              <span className="history-meta">{workflowStatusLabels[run.status]}</span>
            </span>
          </MenuButton>
        ))}
      </div>
    </section>
  );
}

interface Entry { id: string; time: string; text: string; path: string | undefined; item: ReactNode }

/** Chats and workflow runs of the open mode, newest first. */
function sidebarEntries(): Entry[] {
  const code = workspace.mode === "code";
  const known = new Set(workspace.projects.map((project) => project.path));
  const chats = code ? chatHistory().filter(({ first }) => runMode(first) === "code" && known.has(first.folder?.path ?? "")) : generalChats();
  const workflows = code ? [...app.workflowRuns.values()].filter((run) => known.has(run.folder?.path ?? "")) : [];
  return [
    ...chats.map((chat) => ({ id: chat.id, time: chat.latest.startedAt, text: chat.first.prompt, path: chat.first.folder?.path,
      item: <ChatEntry key={chat.id} chat={chat} /> })),
    ...workflows.map((run) => ({ id: run.id, time: run.startedAt, text: `${run.goal ?? ""} ${run.workflowName}`, path: run.folder?.path,
      item: <WorkflowEntry key={run.id} run={run} /> })),
  ].sort((a, b) => b.time.localeCompare(a.time));
}

/** The first `limit` items, with a button for the rest. */
function ShortList({ items, limit, label }: { items: ReactNode[]; limit: number; label: string }) {
  const [all, setAll] = useState(false);
  return (
    <>
      {all ? items : items.slice(0, limit)}
      {items.length > limit && (
        <button type="button" className="history-more" aria-expanded={all} aria-label={`Show ${all ? "fewer" : "more"} ${label}`}
          onClick={() => setAll(!all)}>{all ? "Show less" : "Show more"}</button>
      )}
    </>
  );
}

function ProjectGroup({ project, index, entries }: { project: ProjectFolder; index: number; entries: Entry[] }) {
  const { path, name } = project;
  const open = entries.length > 0 && workspace.expandedProjects.has(path);
  const disclosureLabel = `${open ? "Hide" : "Show"} chats and workflows in ${name}`;
  const listId = `project-chats-${index}`;
  return (
    <div className="project-group">
      <div className="project-heading">
        <MenuButton className="history-item folder-picker" title={path} current={workspace.view === "chats" && path === workspace.folder?.path} target="project" id={path}
          onClick={() => { showView("chats"); void selectWorkspaceProject(() => api.selectProject(path)); }}>
          <Icon name="folder" />
          <span className="history-name">{name}</span>
        </MenuButton>
        <button type="button" className="icon-button project-new-chat" title={`New chat in ${name}`} aria-label={`New chat in ${name}`}
          disabled={isNavigationBlocked()} onClick={() => { showView("chats"); void startProjectChat(path); }}><Icon name="plus" /></button>
        {entries.length > 0 && (
          <button type="button" className="icon-button project-disclosure" title={disclosureLabel} aria-label={disclosureLabel}
            aria-controls={listId} aria-expanded={open} onClick={() => toggle(workspace.expandedProjects, path)}><Icon name="chevron" /></button>
        )}
      </div>
      <div id={listId} className="project-chats" hidden={!open}>
        {open && <ShortList items={entries.map((entry) => entry.item)} limit={5} label={`chats and workflows in ${name}`} />}
      </div>
    </div>
  );
}

/** Projects and recent chats, or the matches while searching. */
export function ChatLists({ query }: { query: string }) {
  appSignal.use();
  const entries = sidebarEntries();
  const { mode, projects } = workspace;
  if (query) {
    const found = entries.filter((entry) => entry.text.toLowerCase().includes(query));
    return (
      <div id="run-list" className="sidebar-scroll">
        <section aria-labelledby="results-title">
          <h2 id="results-title">Results</h2>
          {found.length ? <ShortList key={query} items={found.map((entry) => entry.item)} limit={30} label="results" /> : <p>No chats match.</p>}
        </section>
      </div>
    );
  }
  return (
    <div id="run-list" className="sidebar-scroll">
      {mode === "code" && (
        <section aria-labelledby="projects-title">
          <div className="sidebar-heading">
            <h2 id="projects-title">Projects</h2>
            <button type="button" id="choose-folder" className="icon-button" title="Add project" aria-label="Add project" disabled={isNavigationBlocked()}
              onClick={() => { showView("chats"); void addProject(); }}><Icon name="plus" /></button>
          </div>
          {projects.length ? <ShortList limit={5} label="projects" items={projects.map((project, index) => (
            <ProjectGroup key={project.path} project={project} index={index} entries={entries.filter((entry) => entry.path === project.path)} />
          ))} /> : <p>No projects yet. Use + to add a folder.</p>}
        </section>
      )}
      <section aria-labelledby="history-title">
        <h2 id="history-title">Recents</h2>
        {entries.length ? <ShortList key={mode} items={entries.map((entry) => entry.item)} limit={20} label="recent chats" /> : <p>No chats yet.</p>}
      </section>
    </div>
  );
}
