import { loadAbout } from "./about.js";
import type {
  ProjectFolder, Run, RunCapacity, SidebarMenuRequest, WorkspaceMode,
} from "../shared/contracts.js";
import { compareTurns, conversationId, runMode } from "../shared/conversations.js";
import { applyPreferredProvider, composer, focusPrompt } from "./composer.js";
import { openDocuments } from "./documents/store.js";
import { messageOf } from "./dom.js";
import { freebuff, refreshLatestFreebuff } from "./freebuff.js";
import { loadSettings } from "./settings.js";
import { flushChanges } from "./signal.js";
import { openSmartSettings } from "./smart/settings.js";
import { api, app, appSignal } from "./state.js";
import { catalogs, connection, refreshModels } from "./connectors.js";
import { isCliProvider } from "../shared/editing.js";
import { workflowsChanged } from "./workflows.js";

export type ViewName = "chats" | "workflows" | "documents" | "connectors" | "usage" | "settings";

/** What is open in the app: the view, the workspace, and the selected conversation. */
export const workspace = {
  view: "chats" as ViewName,
  mode: "code" as WorkspaceMode,
  switchingMode: false,
  choosing: false,
  folder: undefined as ProjectFolder | undefined,
  projects: [] as ProjectFolder[],
  /** The project a new Code chat starts in. */
  newProjectPath: undefined as string | undefined,
  chatId: undefined as string | undefined,
  workflowRunId: undefined as string | undefined,
  /** Chats whose background turn finished while another chat was selected. */
  unread: new Set<string>(),
  expandedProjects: new Set<string>(),
  /** The scheduler's limit, so a draft can explain why sending has to wait. */
  capacity: undefined as RunCapacity | undefined,
};
const lastChatByMode: Partial<Record<WorkspaceMode, string | undefined>> = {};
let sidebarMenuOpen = false;
let capacityRequest: Promise<void> | undefined;

export interface ChatSummary {
  id: string;
  first: Run;
  latest: Run;
  count: number;
}

/** Focuses an element once pending changes are on the page. */
export function focusElement(id: string) {
  flushChanges();
  document.getElementById(id)?.focus();
}

export function showView(name: ViewName) {
  document.body.dataset.view = name;
  workspace.view = name;
  appSignal.changed();
  const { selectedId } = connection;
  if (name === "connectors" && !connection.catalogOpen && !connection.preset && isCliProvider(selectedId) && !catalogs[selectedId]) {
    void refreshModels(selectedId);
  }
  if (name === "workflows") workflowsChanged();
  if (name === "usage" || name === "settings") openSmartSettings();
  if (name === "documents") openDocuments();
  if (name === "settings") { loadSettings(); loadAbout(); }
}

export function isRunActive(run: Run) {
  return run.status === "running" || run.status === "stopping";
}

export function chatHistory() {
  const chats = new Map<string, ChatSummary>();
  for (const run of app.runs.values()) {
    // Workflow steps belong to their workflow conversation, and graph agent turns belong
    // to their graph, which opens them from the inspector instead of the chat list.
    if (run.workflowRunId || run.workflowPlanner || run.graphExecutionId) continue;
    const id = conversationId(run);
    const chat = chats.get(id);
    if (chat) {
      if (compareTurns(run, chat.first) < 0) chat.first = run;
      if (compareTurns(run, chat.latest) > 0) chat.latest = run;
      chat.count++;
    } else {
      chats.set(id, { id, first: run, latest: run, count: 1 });
    }
  }
  return [...chats.values()].sort((a, b) => b.latest.startedAt.localeCompare(a.latest.startedAt));
}

export function chatTurns(id = workspace.chatId) {
  if (!id) return [];
  return [...app.runs.values()].filter((run) => conversationId(run) === id).sort(compareTurns);
}

export function rememberRun(run: Run) {
  if ((app.runs.get(run.id)?.revision ?? -1) >= run.revision) return false;
  app.runs.set(run.id, run);
  return true;
}

export function activeRun() {
  return [...app.runs.values()].find(isRunActive);
}

/** The selected chat's own turn, so another chat's run never blocks or redirects this composer. */
export function selectedChatRun() {
  return chatTurns().find(isRunActive);
}

/** Turns in other conversations, which keep working while this chat is selected. */
export function backgroundRuns() {
  return [...app.runs.values()].filter((run) => isRunActive(run) &&
    !run.workflowRunId && !run.workflowPlanner && !run.graphExecutionId && conversationId(run) !== workspace.chatId);
}

export function selectedChatWorkflow() {
  return workspace.workflowRunId ? app.workflowRuns.get(workspace.workflowRunId) : undefined;
}

export function refreshCapacity() {
  if (capacityRequest) return;
  capacityRequest = api.runCapacity().then((value) => {
    workspace.capacity = value;
    appSignal.changed();
  }, () => undefined).finally(() => { capacityRequest = undefined; });
}

export function projectChats(path = workspace.folder?.path, chats = chatHistory()) {
  return path ? chats.filter(({ first }) => runMode(first) === "code" && first.folder?.path === path) : [];
}

export function generalChats(chats = chatHistory()) {
  return chats.filter(({ first }) => runMode(first) === "chat");
}

export function recentChatId() {
  return (workspace.mode === "chat" ? generalChats() : projectChats())[0]?.id;
}

/** Shows an action's failure under the composer. */
export function showError(error: unknown) {
  composer.error = messageOf(error, "Honeycomb could not complete the action.");
  appSignal.changed();
}

/** Call after the selected conversation changes, so its draft and connector are the ones shown. */
export function chatsChanged() {
  composer.restoreDraft();
  applyPreferredProvider();
  appSignal.changed();
}

export function selectChat(id: string | undefined) {
  if (composer.starting) return;
  workspace.workflowRunId = undefined;
  freebuff.viewedId = undefined;
  workspace.chatId = id;
  if (id) workspace.unread.delete(id);
  chatsChanged();
}

export async function switchMode(next: WorkspaceMode) {
  if (workspace.mode === next || workspace.switchingMode || workspace.choosing || composer.starting) return;
  workspace.switchingMode = true;
  appSignal.changed();
  try {
    await api.setMode(next);
    lastChatByMode[workspace.mode] = workspace.chatId;
    workspace.workflowRunId = undefined;
    freebuff.viewedId = undefined;
    workspace.mode = next;
    workspace.chatId = Object.hasOwn(lastChatByMode, next) ? lastChatByMode[next] : recentChatId();
    composer.error = "";
    chatsChanged();
  } catch (error) {
    showError(error);
  } finally {
    workspace.switchingMode = false;
    appSignal.changed();
    refreshLatestFreebuff();
  }
}

export async function selectWorkspaceProject(
  select: () => Promise<ProjectFolder | undefined>,
  { register = false, startNew = false, chatId }: { register?: boolean; startNew?: boolean; chatId?: string } = {},
) {
  if (workspace.mode !== "code" || workspace.choosing || composer.starting || workspace.switchingMode || freebuff.busy) return false;
  workspace.choosing = true;
  composer.error = "";
  appSignal.changed();
  try {
    const selection = await select();
    if (!selection) return false;
    if (!workspace.projects.some((entry) => entry.path === selection.path)) {
      if (!register) return false;
      workspace.projects.push(selection);
    }
    const previous = workspace.folder?.path;
    const keepChat = register && !startNew && previous === selection.path;
    if (previous !== selection.path || (startNew && workspace.chatId)) composer.editAccess.delete("new:code");
    if (previous !== selection.path || startNew) composer.attachments.delete("new:code");
    if (!keepChat) freebuff.viewedId = undefined;
    workspace.folder = selection;
    if (!keepChat || startNew) workspace.workflowRunId = undefined;
    if (!keepChat) workspace.chatId = startNew ? undefined : chatId && chatTurns(chatId).length ? chatId : projectChats()[0]?.id;
    if (workspace.chatId) workspace.unread.delete(workspace.chatId);
    workspace.newProjectPath = workspace.chatId ? undefined : selection.path;
    return true;
  } catch (error) {
    showError(error);
    return false;
  } finally {
    workspace.choosing = false;
    chatsChanged();
    refreshLatestFreebuff();
  }
}

export async function startProjectChat(path: string) {
  if (await selectWorkspaceProject(() => api.selectProject(path), { startNew: true })) focusPrompt();
}

export async function addProject() {
  await selectWorkspaceProject(() => api.chooseFolder(), { register: true });
}

/** Browses for the project of a new chat. */
export async function browseForProject() {
  if (await selectWorkspaceProject(() => api.chooseFolder(), { register: true, startNew: true })) focusPrompt();
  else focusElement("composer-project-picker");
}

export function newChat() {
  composer.error = "";
  if (workspace.mode === "code") {
    workspace.newProjectPath = undefined;
    composer.editAccess.delete("new:code");
    composer.attachments.delete("new:code");
  }
  selectChat(undefined);
  focusElement(workspace.mode === "code" ? "composer-project-picker" : "prompt");
}

export async function showSidebarMenu(request: SidebarMenuRequest, button: HTMLButtonElement) {
  if (sidebarMenuOpen) return;
  sidebarMenuOpen = true;
  button.focus({ preventScroll: true });
  try {
    if (!await api.showSidebarMenu(request)) return;
    const { target, id } = request;
    if (target === "project") {
      workspace.projects = workspace.projects.filter((project) => project.path !== id);
      workspace.expandedProjects.delete(id);
      const lastCodeChat = lastChatByMode.code;
      if (lastCodeChat && chatTurns(lastCodeChat)[0]?.folder?.path === id) delete lastChatByMode.code;
      if (workspace.folder?.path === id) {
        workspace.folder = undefined;
        workspace.newProjectPath = undefined;
        if (workspace.mode === "code") workspace.chatId = undefined;
      }
    } else if (target === "workflow") {
      app.workflowRuns.delete(id);
      if (workspace.workflowRunId === id) {
        workspace.workflowRunId = undefined;
        workspace.chatId = recentChatId();
        composer.dropDraft();
      }
      composer.drafts.delete(`workflow:${id}`);
      composer.editAccess.delete(`workflow:${id}`);
    } else {
      for (const turn of chatTurns(id)) app.runs.delete(turn.id);
      if (lastChatByMode.chat === id) delete lastChatByMode.chat;
      if (lastChatByMode.code === id) delete lastChatByMode.code;
      if (workspace.chatId === id) {
        workspace.chatId = recentChatId();
        composer.dropDraft();
      }
      composer.drafts.delete(`chat:${id}`);
      composer.editAccess.delete(`chat:${id}`);
    }
    composer.error = "";
    const restoreFocus = button === document.activeElement || document.activeElement === document.body;
    chatsChanged();
    if (restoreFocus) {
      flushChanges();
      const next = document.querySelector<HTMLButtonElement>('#run-list .history-item[aria-current="true"]:not([hidden] *)');
      (next ?? document.getElementById("new-task"))?.focus();
    }
  } catch (error) {
    showError(error);
  } finally {
    sidebarMenuOpen = false;
  }
}
