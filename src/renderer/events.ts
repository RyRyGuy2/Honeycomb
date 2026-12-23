import { startAbout } from "./about.js";
import { conversationId } from "../shared/conversations.js";
import { startConnectorSetup } from "./components/ConnectorSetupDialog.js";
import { chooseConnector, refreshConnectors, tests } from "./connectors.js";
import { startDocuments } from "./documents/store.js";
import { freebuff, refreshLatestFreebuff } from "./freebuff.js";
import { refreshCheckpoints } from "./reviews.js";
import { refreshActivity } from "./smart/usage.js";
import { api, app, appSignal } from "./state.js";
import { chatsChanged, recentChatId, refreshCapacity, rememberRun, showError, showView, workspace } from "./workspace.js";
import {
  flushGraphLayout, loadAgentGraphs, loadGraphExecutions, loadGraphTemplates, loadTemplates, loadWorkflowRuns, loadWorkflows, openChatWorkflow,
  rememberGraphExecution, rememberWorkflowRun, scheduleGraphUpdate, workflowState, workflowsChanged,
} from "./workflows.js";

function followRuns() {
  api.onRunChanged((run) => {
    const previous = app.runs.get(run.id);
    const finished = !previous?.finishedAt && Boolean(run.finishedAt);
    if (finished) void refreshCheckpoints();
    if (!rememberRun(run)) return;
    const id = conversationId(run);
    // Each connector test opens as a chat, so the prompt and live reply are visible while it runs.
    if (run.connectorTest && tests.busy && !previous) {
      workspace.workflowRunId = undefined;
      freebuff.viewedId = undefined;
      workspace.chatId = id;
      workspace.unread.delete(id);
      if (workspace.view !== "chats") showView("chats");
    }
    const statusChanged = previous?.status !== run.status;
    if (statusChanged) refreshCapacity();
    // A turn that finishes in a chat the owner is not looking at leaves a mark in the sidebar.
    if (finished && !run.workflowRunId && !run.workflowPlanner && !run.graphExecutionId && id !== workspace.chatId) workspace.unread.add(id);
    if (run.workflowRunId) scheduleGraphUpdate(run.workflowRunId);
    if (workspace.view === "usage" && (statusChanged || run.events.at(-1)?.type === "usage")) void refreshActivity();
    if (statusChanged && !run.workflowRunId) chatsChanged();
    else appSignal.changed();
  });
}

function followWorkflows() {
  api.onWorkflowChanged((change) => {
    if (change.type === "open") {
      void loadWorkflowRuns().then(() => {
        showView("chats");
        void openChatWorkflow(change.runId);
      });
    } else if (change.type === "definitions") {
      void loadWorkflows().then(workflowsChanged);
    } else if (rememberWorkflowRun(change.run)) {
      scheduleGraphUpdate(change.run.id);
      if (workspace.view === "usage") void refreshActivity();
      appSignal.changed();
    }
  });
  api.onGraphChanged((change) => {
    if (change.type === "definitions") {
      void loadAgentGraphs();
      return;
    }
    const { execution } = change;
    if (!rememberGraphExecution(execution)) return;
    const { view, agentGraph } = workflowState;
    if (view.kind === "agent-execution" && view.executionId === execution.id) agentGraph?.model.updateExecution(execution);
    appSignal.changed();
  });
}

/** Connects the views to the app's events and loads the saved workspace. */
export function start() {
  startConnectorSetup({ refresh: async () => { await refreshConnectors(); return app.connectors; }, chooseConnector });
  followRuns();
  followWorkflows();
  window.addEventListener("focus", refreshLatestFreebuff);
  window.addEventListener("pagehide", flushGraphLayout);
  chatsChanged();
  void refreshConnectors();
  void api.getState().then((state) => {
    freebuff.worktrees = state.worktrees ?? [];
    workspace.folder = state.folder;
    workspace.projects = state.projects;
    workspace.mode = state.mode === "chat" ? "chat" : "code";
    workspace.capacity = state.capacity;
    refreshLatestFreebuff();
    for (const run of state.runs) rememberRun(run);
    if (workspace.view === "usage") void refreshActivity();
    workspace.chatId ??= recentChatId();
    chatsChanged();
    void loadWorkflows();
    void loadTemplates();
    void loadWorkflowRuns();
    void loadAgentGraphs();
    void loadGraphExecutions();
    void loadGraphTemplates();
    void refreshCheckpoints();
  }).catch(showError);
  void startAbout();
  startDocuments(() => workspace.folder?.path);
}
