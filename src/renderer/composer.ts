import type { FreebuffAttachment, SmartRunRequest, WorkflowRun } from "../shared/contracts.js";
import { composerConnectors } from "../shared/connectors.js";
import { isCliProvider, supportsWorktreeEditing } from "../shared/editing.js";
import { findKey, redactKeys } from "../shared/secrets.js";
import { openConnectorSetup } from "./components/ConnectorSetupDialog.js";
import { catalogs, connection, isLoadingModels, modelPicker, refreshModels } from "./connectors.js";
import type { ModelPicker } from "./connectors.js";
import { freebuff, freebuffAction, latestActiveFreebuff, pendingFreebuff } from "./freebuff.js";
import { countLabel, effortLabel, statusLabels } from "./labels.js";
import { createSignal, flushChanges } from "./signal.js";
import { api, app, appSignal } from "./state.js";
import { chatProviderId, handoffProvider, isFreecodeHidden } from "./providers.js";
import {
  activeRun, backgroundRuns, chatTurns, chatsChanged, refreshCapacity, selectedChatRun, selectedChatWorkflow, showError, workspace,
} from "./workspace.js";
import { isWorkflowInProgress, loadWorkflowRuns, openChatWorkflow, stopWorkflowRun, workflowState, workflowsBusy } from "./workflows.js";

/** Typing only re-renders what depends on the draft, not every open chat. */
export const promptSignal = createSignal();

const drafts = new Map<string, string>();
let draftKey: string | undefined;

export const composer = {
  prompt: "",
  provider: "codex",
  smart: true,
  starting: false,
  /** Shown under the composer until the next change. */
  error: "",
  /** The kind of key found in the message, while asking whether to send it. */
  foundKey: undefined as string | undefined,
  drafts,
  attachments: new Map<string, FreebuffAttachment>(),
  editAccess: new Set<string>(),
  timeouts: new Map<string, string>(),
  continuous: { on: false, acceptance: "", milestones: "", attempts: "20" },
  draftKey: () => draftKey,
  /** Shows the selected conversation's own draft and keeps the one that was open. */
  restoreDraft() {
    const key = workspace.workflowRunId ? `workflow:${workspace.workflowRunId}`
      : workspace.chatId ? `chat:${workspace.chatId}` : `new:${workspace.mode}`;
    if (key === draftKey) return;
    if (draftKey) drafts.set(draftKey, composer.prompt);
    draftKey = key;
    setPrompt(drafts.get(key) ?? "");
  },
  /** Forgets the open draft because its conversation was deleted. */
  dropDraft() { draftKey = undefined; },
};

const chatCodexModel = { value: "" };
const efforts = {
  choices: new Map<string, string[]>(),
  loading: new Set<string>(),
  selected: new Map<string, string>(),
};
const DEFAULT_TIMEOUT = "300000";
export const TIMEOUTS = [["300000", "5 minutes"], ["600000", "10 minutes"], ["1200000", "20 minutes"], ["1800000", "30 minutes"]] as const;

export function setPrompt(value: string) {
  composer.foundKey = undefined;
  composer.prompt = value;
  promptSignal.changed();
}

export function typePrompt(value: string) {
  setPrompt(value);
  if (!composer.error) return;
  composer.error = "";
  appSignal.changed();
}

export function focusPrompt() {
  flushChanges();
  document.getElementById("prompt")?.focus();
}

/** Connector choices in the composer, with the manual handoffs last. */
export function providerOptions() {
  const freecodeHidden = isFreecodeHidden();
  const available = composerConnectors(app.connectors, { mode: workspace.mode, smart: composer.smart })
    // Freecode is never runnable, so it is offered only as its own handoff entry.
    .filter((connector) => connector.id !== "freecode");
  const handoffs = workspace.mode === "code" && !composer.smart;
  const placeholder = available.length || handoffs ? undefined
    : app.connectors.some((connector) => connector.status === "checking") ? "Checking connectors…" : "No connectors connected";
  return {
    available, placeholder, handoffs, freecodeHidden,
    choices: [...available.map((connector) => connector.id as string), ...(handoffs ? ["freebuff", ...(freecodeHidden ? [] : ["freecode"])] : [])],
  };
}

/** Keeps the selected connector valid, and follows the connector a selected chat already uses. */
export function applyPreferredProvider() {
  const { choices } = providerOptions();
  const previous = (composer.smart ? undefined : chatTurns()[0]?.providerId) ?? composer.provider;
  composer.provider = previous && choices.includes(previous) ? previous : choices[0] ?? "";
}

/** Selects a connector for a new chat from another view. Smart chooses connectors itself, so it is turned off. */
export function offerProvider(id: string) {
  composer.smart = false;
  const { choices } = providerOptions();
  composer.provider = id === "freebuff" || id === "freecode" || choices.includes(id) ? id : "";
}

export function changeProvider(id: string) {
  composer.provider = id;
  composer.error = "";
  if (handoffProvider() === "freebuff" && draftKey && !pendingFreebuff()) {
    const worktree = latestActiveFreebuff();
    if (worktree) composer.attachments.set(draftKey, { worktreeId: worktree.id, source: "saved" });
  }
  if (!composer.smart && draftKey && !supportsWorktreeEditing(chatProviderId())) composer.editAccess.delete(draftKey);
  chatsChanged();
}

export function toggleSmart() {
  composer.smart = !composer.smart;
  composer.error = "";
  applyPreferredProvider();
  appSignal.changed();
  focusPrompt();
}

export function setEditAccess(edit: boolean) {
  if (!draftKey) return;
  if (edit) composer.editAccess.add(draftKey);
  else composer.editAccess.delete(draftKey);
  composer.error = "";
  appSignal.changed();
}

export function setTimeLimit(value: string) {
  if (draftKey) composer.timeouts.set(draftKey, value);
  composer.error = "";
  appSignal.changed();
}

export function setContinuous(change: Partial<typeof composer.continuous>) {
  Object.assign(composer.continuous, change);
  appSignal.changed();
}

export function removeFreebuffContext() {
  if (draftKey) composer.attachments.delete(draftKey);
  composer.error = "";
  appSignal.changed();
  focusPrompt();
}

function usesCodexChat() {
  return workspace.mode === "chat" && chatProviderId() === "codex";
}

/** Codex keeps a separate model for general chats, which is not saved as the connector's default. */
export function setCodexChatModel(model: string) {
  chatCodexModel.value = model;
  composer.error = "";
  appSignal.changed();
}

export function savesCodexChatModel() {
  return usesCodexChat();
}

function basePicker() {
  return modelPicker(chatProviderId(), { short: true, selected: usesCodexChat() ? chatCodexModel.value : undefined });
}

function effortKey(model: string) {
  return `${usesCodexChat() ? "chat-codex" : chatProviderId()}:${model}`;
}

export interface ThinkingPicker { choices: string[]; value: string; disabled: boolean; title: string }

/** The composer's model and thinking level, which depend on each other. */
export function chatModel(): { model: ModelPicker; thinking: ThinkingPicker } {
  const providerId = chatProviderId();
  const model = basePicker();
  const key = effortKey(model.value);
  const catalog = catalogs[providerId];
  const entry = catalog?.models.find((item) => item.id === model.value);
  const choices = providerId !== "opencode" ? entry?.efforts ?? catalog?.defaultEfforts ?? [] : efforts.choices.get(key) ?? [];
  const saved = efforts.selected.get(key) ?? "";
  const value = choices.includes(saved) ? saved : "";
  return { model, thinking: {
    choices, value, disabled: !choices.length || model.disabled,
    title: efforts.loading.has(key) ? "Looking for thinking levels…"
      : choices.length ? "Thinking level" : "This model uses its default thinking level",
  } };
}

export function setThinking(value: string) {
  efforts.selected.set(effortKey(basePicker().value), value);
  appSignal.changed();
}

/** Loads the models and thinking levels the composer is about to offer. */
export function loadComposerChoices() {
  if (workspace.mode === "code" && handoffProvider()) return;
  const providerId = chatProviderId();
  const catalog = catalogs[providerId];
  if (!catalog) {
    if (workspace.view === "chats" && app.connectors.some((connector) => connector.id === providerId && connector.status === "detected")) {
      void refreshModels(providerId);
    }
    return;
  }
  if (providerId !== "opencode") return;
  const model = basePicker().value;
  const key = effortKey(model);
  if (efforts.choices.has(key) || efforts.loading.has(key)) return;
  efforts.loading.add(key);
  void api.listOpenCodeEfforts(model).then(
    (choices) => { efforts.choices.set(key, choices); },
    () => { efforts.choices.set(key, []); },
  ).finally(() => {
    efforts.loading.delete(key);
    appSignal.changed();
  });
}

export function workflowCommand(value: string) {
  const command = /^\/workflow(?:\s+([\s\S]*))?$/i.exec(value.trim());
  return command ? (command[1] ?? "").trim() : undefined;
}

/** Claude Code's own /login needs its terminal, so Honeycomb opens that instead of sending the text. */
function isClaudeLogin() {
  return chatProviderId() === "claude" && /^\/login$/i.test(composer.prompt.trim());
}

/** Navigation stays available while other chats work; only this chat's own turn blocks its composer. */
export function isNavigationBlocked() {
  return workspace.choosing || composer.starting || workspace.switchingMode;
}

/** Everything the composer shows, worked out from the current state. */
export function composerControls() {
  const { mode, capacity } = workspace;
  const { smart, prompt } = composer;
  const text = prompt.trim();
  const active = selectedChatRun();
  const workflow = selectedChatWorkflow();
  const background = backgroundRuns();
  const busy = Boolean(active) || composer.starting || workspace.switchingMode || freebuff.busy;
  const navigating = isNavigationBlocked();
  const anyActive = Boolean(activeRun());
  const smartBlocked = smart && (workflowsBusy() || anyActive);
  // A Smart send starts a workflow, so only a Solo turn waits on a free run slot.
  const capacityFull = !smart && capacity !== undefined && capacity.active >= capacity.limit;
  const providerId = chatProviderId();
  const provider = app.connectors.find((connector) => connector.id === providerId);
  const saving = connection.pendingModel?.providerId === providerId;
  const modelPending = isLoadingModels(providerId) || saving;
  const needsProject = mode === "code" && (!workspace.folder || (!workspace.chatId && workspace.newProjectPath !== workspace.folder.path));
  const freebuffMode = !smart && handoffProvider() !== undefined;
  const handoffName = handoffProvider() === "freecode" ? "Freecode" : "Freebuff";
  const modelRequired = providerId.startsWith("chat:") || (providerId === "kilo" && catalogs.kilo?.freeOnly !== false);
  const invocation = workflowCommand(prompt) !== undefined;
  const { model, thinking } = chatModel();
  const attachment = pendingFreebuff();
  const canEdit = mode === "code" && (smart || supportsWorktreeEditing(providerId));
  const editing = canEdit && draftKey !== undefined && composer.editAccess.has(draftKey);
  const thinkingHidden = freebuffMode || modelRequired;
  const modelMissing = modelRequired && !model.value;

  const savedTimeout = (draftKey && composer.timeouts.get(draftKey)) || String(chatTurns().at(-1)?.timeoutMs ?? DEFAULT_TIMEOUT);
  const timeout = TIMEOUTS.some(([value]) => value === savedTimeout) ? savedTimeout : DEFAULT_TIMEOUT;

  let runDisabled = invocation ? busy || workflowState.busy || navigating
    : needsProject || busy || navigating || smartBlocked || (capacityFull && !active) || !text ||
      (smart ? !isCliProvider(composer.provider) || modelPending || provider?.status !== "detected" || modelMissing
        : !freebuffMode && (modelPending || provider?.status !== "detected" || modelMissing));
  // The separate "Start new worktree" action follows the plain send rule, before a workflow changes it.
  const freshDisabled = !freebuffMode || runDisabled;
  let sendLabel = invocation ? "Run workflow" : smart ? "Run Smart"
    : freebuffMode ? (latestActiveFreebuff() ? `Continue in ${handoffName}` : `Open in ${handoffName}`)
      : editing ? "Send edit" : workspace.chatId || mode === "chat" ? "Send" : "Run task";
  if (workflow && !isWorkflowInProgress(workflow) && !workflow.smart) sendLabel = "Continue workflow";

  let message = composer.error;
  if (!message && invocation) message = "Run a saved workflow with /workflow <name> <prompt>.";
  if (!message && needsProject) message = "Choose a project above to start a Code chat.";
  if (!message && active) {
    message = active.workflowRunId ? "A workflow step is running. Choose its run in the sidebar to follow it."
      : `${active.providerName} is ${statusLabels[active.status].toLowerCase()}.`;
  }
  if (!message && smart && anyActive) message = "Smart needs the free run slots. Switch to Solo to work alongside another chat.";
  if (!message && smart && workflowsBusy()) message = "A workflow is running.";
  if (!message && freebuffMode) {
    message = freebuff.busy ? `Opening ${handoffName} and copying your prompt…`
      : `Write a task, then choose Open in ${handoffName}. Honeycomb will copy it and show the next steps.`;
  }
  if (!message && provider?.status === "checking") message = `Checking for ${provider.name}…`;
  if (!message && provider?.status !== "detected") message = `${provider?.name ?? "The connector"} is unavailable. See Connectors for details.`;
  if (!message && providerId === "claude" && provider?.signedIn === false) message = "Claude Code isn't signed in. Type /login and press Enter.";
  if (!message && modelPending) message = saving ? `Saving ${provider?.name} model…` : `Loading ${provider?.name} models…`;
  if (!message && modelMissing) message = providerId === "kilo" ? "Choose a verified free Kilo model in Connectors." : "Choose a model or enter a model ID in Connectors.";
  if (!message && capacityFull) {
    message = `All ${capacity.limit} run ${capacity.limit === 1 ? "slot is" : "slots are"} in use. Your draft is kept; send it when a run finishes.`;
  }
  if (!message && !workspace.chatId && background.length) {
    message = `${countLabel(background.length, "other chat")} ${background.length === 1 ? "is" : "are"} still working in the background.`;
  }
  if (!message && smart) message = "Smart answers directly or proposes agents to save paid usage.";
  if (workflow?.smart) {
    const accepting = workflow.status === "running" || workflow.status === "waiting";
    const terminal = !isWorkflowInProgress(workflow);
    runDisabled = composer.starting || (terminal && busy) || (!accepting && !terminal) || !text || text.length > 2_000;
    sendLabel = terminal ? "Continue workflow" : "Send follow-up";
    message = composer.error || (accepting ? "Follow-ups reach Smart at its next decision point; the current worker continues."
      : terminal ? "Continue this workflow with another step." : "This Smart run has ended. Start a new chat to send another task.");
  } else if (workflow && !isWorkflowInProgress(workflow)) {
    message = composer.error || "Continue this workflow with another step in the same project.";
  }
  const login = isClaudeLogin();
  if (login) {
    // Signing in needs no project, model or free run slot.
    runDisabled = navigating;
    sendLabel = "Sign in";
    message = composer.error || "Send /login to open Claude Code sign-in.";
  }

  const chatActive = active?.workflowRunId || active?.workflowPlanner ? undefined : active;
  const stoppable = workflow ?? chatActive;
  const options = providerOptions();
  const modelLabel = [...model.free, ...model.local, ...model.online].find((item) => item.value === model.value)?.label;
  const thinkingLabel = !thinkingHidden && thinking.value ? effortLabel(thinking.value) : "";
  return {
    busy, runDisabled, freshDisabled, sendLabel, message, login, options, model, thinking, thinkingHidden, freebuffMode, canEdit, editing, timeout,
    providerDisabled: (!smart && Boolean(workspace.chatId)) || busy || !composer.provider,
    stop: {
      hidden: workflow ? !isWorkflowInProgress(workflow) : !chatActive,
      disabled: workflow ? workflowState.busy || workflow.status === "stopping" : chatActive?.status === "stopping",
      label: stoppable?.status === "stopping" ? "Stopping…" : workflow ? "Stop workflow" : "Stop run",
    },
    context: {
      hidden: smart || freebuffMode || (!attachment && !chatTurns().some((turn) => turn.freebuffContext)),
      label: attachment ? attachment.source === "export" ? "Freebuff transcript attached" : "Freebuff exchange attached" : "Freebuff context included",
      removable: !smart && !freebuffMode && Boolean(attachment),
    },
    accessHidden: mode !== "code" || freebuffMode,
    timeoutHidden: smart || freebuffMode || Boolean(workflow) || !isCliProvider(providerId),
    continuousHidden: !smart || freebuffMode || Boolean(workflow),
    modelSummary: [modelLabel ?? (model.fallbackDisabled ? "Choose a model" : model.disabled ? "Loading models…" : "Default model"), thinkingLabel].filter(Boolean).join(" · "),
    settingsSummary: [
      smart ? "Smart" : "Solo",
      mode === "code" ? freebuffMode ? `${handoffName} handoff` : editing ? "Edit in worktree" : "Read-only" : "Chat",
    ].join(" · "),
  };
}

export async function stopSelected() {
  const workflow = selectedChatWorkflow();
  if (workflow) return stopWorkflowRun(workflow);
  const run = selectedChatRun();
  if (run) await api.stopRun(run.id).catch(showError);
}

/** Runs one send, keeping whatever was typed while it was starting. */
async function send(action: (draft: string) => Promise<void>, finished = () => appSignal.changed()) {
  const draft = composer.prompt;
  composer.starting = true;
  composer.error = "";
  appSignal.changed();
  try {
    await action(draft);
  } catch (error) {
    showError(error);
  } finally {
    composer.starting = false;
    finished();
  }
}

function clearSent(draft: string) {
  if (composer.prompt === draft) setPrompt("");
}

export function removeKeys() {
  setPrompt(redactKeys(composer.prompt));
  focusPrompt();
}

/** A key in a message goes to the provider and stays in the saved chat, so the user is asked first. */
export function submitPrompt(allowKey = false) {
  if (composerControls().runDisabled) return;
  composer.foundKey = allowKey ? undefined : findKey(composer.prompt);
  promptSignal.changed();
  if (composer.foundKey) return;
  if (isClaudeLogin()) {
    typePrompt("");
    void openConnectorSetup("claude", "login");
    return;
  }
  const workflow = selectedChatWorkflow();
  if (workflow?.smart) {
    void send(async (draft) => {
      await api.messageSmart({ runId: workflow.id, message: draft });
      clearSent(draft);
    });
    return;
  }
  if (workflow && !isWorkflowInProgress(workflow)) {
    void continueCompletedWorkflow(workflow);
    return;
  }
  const invocation = workflowCommand(composer.prompt);
  if (invocation !== undefined) void runWorkflowFromChat(invocation);
  else if (composer.smart) void runSmart();
  else if (handoffProvider()) void freebuffAction("send", latestActiveFreebuff()?.id);
  else void startTask();
}

async function startTask() {
  const connector = app.connectors.find((entry) => entry.id === composer.provider);
  if (!connector || composer.starting) return;
  const { editing: edit, model, thinking, timeout } = composerControls();
  const key = draftKey;
  const attachment = pendingFreebuff();
  const { chatId } = workspace;
  await send(async (draft) => {
    const runId = await api.startRun({
      providerId: connector.id, conversationId: chatId, prompt: draft, effort: thinking.value, model: model.value,
      ...(isCliProvider(connector.id) ? { timeoutMs: Number(timeout) } : {}),
      ...(edit ? { edit: true } : {}),
      ...(attachment ? { freebuff: attachment } : {}),
    });
    if (attachment && key) composer.attachments.delete(key);
    clearSent(draft);
    if (!chatId && edit) {
      composer.editAccess.delete("new:code");
      composer.editAccess.add(`chat:${runId}`);
    }
    workspace.chatId = chatId ?? runId;
    const timeLimit = key && !chatId ? composer.timeouts.get(key) : undefined;
    if (timeLimit) composer.timeouts.set(`chat:${runId}`, timeLimit);
    if (workspace.mode === "code") workspace.newProjectPath = undefined;
  }, () => {
    refreshCapacity();
    chatsChanged();
  });
}

function orchestrator() {
  const { model, thinking } = chatModel();
  return isCliProvider(composer.provider) ? { connector: composer.provider, model: model.value, effort: thinking.value } : undefined;
}

/** Opens a workflow that was just started, once its record is here. */
async function openStarted(id: string, draft: string) {
  clearSent(draft);
  if (!app.workflowRuns.has(id)) await loadWorkflowRuns();
  void openChatWorkflow(id);
}

async function runSmart() {
  const route = orchestrator();
  if (composer.starting || !route) return;
  const { on, acceptance, milestones, attempts } = composer.continuous;
  const { editing } = composerControls();
  const request: Omit<SmartRunRequest, "goal"> = {
    projectPath: workspace.mode === "code" ? (chatTurns()[0]?.folder?.path ?? workspace.newProjectPath) : undefined,
    conversationId: workspace.chatId,
    access: workspace.mode === "chat" ? "chat" : editing ? "edit" : "review",
    orchestrator: route,
    ...(on ? { continuous: {
      acceptance: acceptance.trim() || composer.prompt.trim(),
      milestones: milestones.split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 12).map((title) => ({ title })),
      budget: { maxWorkerAttempts: Math.max(1, Math.min(200, Number(attempts) || 20)) },
    } } : {}),
  };
  await send(async (draft) => openStarted(await api.startSmart({ goal: draft, ...request }), draft));
}

async function continueCompletedWorkflow(workflow: WorkflowRun) {
  const route = orchestrator();
  if (composer.starting || !route) return;
  await send(async (draft) => openStarted(await api.startSmart({
    goal: draft,
    projectPath: workflow.folder?.path,
    sourceWorkflowId: workflow.id,
    access: workflow.worktree ? "edit" : workflow.folder ? "review" : "chat",
    orchestrator: route,
  }), draft), chatsChanged);
}

async function runWorkflowFromChat(argument: string) {
  if (composer.starting || workflowState.busy) return;
  const projectPath = workspace.mode !== "code" ? undefined
    : workspace.chatId ? chatTurns()[0]?.folder?.path : workspace.newProjectPath;
  await send(async (draft) => openStarted(await api.runWorkflowCommand({ argument, projectPath }), draft));
}
