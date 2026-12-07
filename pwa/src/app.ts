import type {
  RemoteCommandName, RemoteConversationSummary, RemoteEventEnvelope, RemoteExecution, RemoteRunSummary, RemoteSnapshot,
  RemoteUsage, RemoteWorkflowSummary, RemoteWorktree, RemoteReview, RemoteRunDetail, RemoteErrorBody,
} from "../../src/shared/remote-contracts.js";
import { createRemoteApi, RemoteApiError } from "./api.js";
import type { ConnectionState, RemoteApi } from "./api.js";
import {
  createDeviceKey, deleteDraft, forgetIdentity, loadDrafts, loadIdentity, saveDraft, saveIdentity, signChallenge,
} from "./device.js";
import type { StoredIdentity } from "./device.js";

type Tab = "home" | "chats" | "graphs" | "review" | "more";

interface AppState {
  tab: Tab;
  connection: ConnectionState;
  snapshot?: RemoteSnapshot;
  /** Live text per run, so a streamed reply does not reload the whole transcript. */
  liveText: Map<string, string>;
  drafts: Map<string, string>;
  error?: string;
  busy: Set<string>;
  route: Route;
  usage?: RemoteUsage;
  review?: RemoteReview;
  openConversation?: string;
  openExecution?: string;
  openWorkflow?: string;
  /** Set while this phone waits for the computer to approve it. */
  pendingClaim?: PendingClaim;
  claimStatus?: string;
}

type Route =
  | { name: "tabs" }
  | { name: "pair"; computerId?: string; endpoint?: string; secret?: string; deviceName?: string }
  | { name: "chat"; conversationId: string }
  | { name: "execution"; id: string }
  | { name: "review"; worktreeId: string };

interface PendingClaim {
  claimId: string;
  /** Held in memory only; it never touches storage or the address bar. */
  receipt: string;
  code: string;
  computerName: string;
}

const COMPARISON_PROMPT = "Compare this code with the one on your computer, then approve it there.";

const state: AppState = {
  tab: "home",
  connection: { kind: "idle" },
  liveText: new Map(),
  drafts: new Map(),
  busy: new Set(),
  route: { name: "tabs" },
};

let api: RemoteApi | undefined;
let identity: StoredIdentity | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

const element = <T extends HTMLElement>(id: string) => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`The app is missing ${id}.`);
  return found as T;
};

const view = element<HTMLElement>("view");
const connectionLabel = element<HTMLElement>("connection");
const computerName = element<HTMLElement>("computer-name");
const offlineBanner = element<HTMLElement>("offline-banner");
const updateBanner = element<HTMLElement>("update-banner");
const announcer = element<HTMLElement>("announcer");

function announce(text: string) {
  announcer.textContent = "";
  setTimeout(() => { announcer.textContent = text; }, 30);
}

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K, className?: string, text?: string,
): HTMLElementTagNameMap[K] {
  const created = document.createElement(tag);
  if (className) created.className = className;
  // Text is always set as text, never parsed as markup.
  if (text !== undefined) created.textContent = text;
  return created;
}

function button(label: string, options: { className?: string; disabled?: boolean; onClick?: () => void } = {}) {
  const created = node("button", `button ${options.className ?? ""}`.trim(), label);
  created.type = "button";
  created.disabled = options.disabled === true;
  if (options.onClick) created.addEventListener("click", options.onClick);
  return created;
}

function draftKey(conversationId: string) {
  return `${identity?.computerId ?? "unknown"}:${conversationId}`;
}

function relativeTime(value: string | undefined) {
  if (!value) return "";
  const delta = Date.now() - Date.parse(value);
  if (!Number.isFinite(delta)) return "";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function statusPill(status: string) {
  const className = /running|starting|queued|waiting|in_progress/.test(status) ? "pill-running"
    : /completed|applied|kept|approved/.test(status) ? "pill-done"
    : /failed|cancelled|interrupted|blocked/.test(status) ? "pill-failed"
    : "";
  return node("span", `pill ${className}`.trim(), status.replace(/_/g, " "));
}

/** A phone must never claim to be connected while state is stale or resyncing. */
function renderConnection() {
  const connection = state.connection;
  connectionLabel.className = "status";
  switch (connection.kind) {
    case "connected":
      connectionLabel.textContent = state.snapshot?.hostBusy ? "Working" : "Connected";
      connectionLabel.classList.add(state.snapshot?.hostBusy ? "status-working" : "status-online");
      computerName.textContent = state.snapshot?.computerName ?? "Honeycomb computer";
      break;
    case "connecting":
      connectionLabel.textContent = "Connecting";
      connectionLabel.classList.add("status-working");
      break;
    case "reconnecting":
      connectionLabel.textContent = "Reconnecting";
      connectionLabel.classList.add("status-working");
      break;
    case "auth_required":
      connectionLabel.textContent = "Authentication required";
      connectionLabel.classList.add("status-error");
      break;
    case "revoked":
      connectionLabel.textContent = "Access revoked";
      connectionLabel.classList.add("status-error");
      break;
    case "unreachable":
      connectionLabel.textContent = "PC unreachable";
      connectionLabel.classList.add("status-error");
      break;
    default:
      connectionLabel.textContent = "Not connected";
      connectionLabel.classList.add("status-offline");
  }
  const offline = connection.kind !== "connected";
  offlineBanner.hidden = !offline || connection.kind === "idle";
  if (connection.kind === "reconnecting") {
    offlineBanner.textContent = "Reconnecting to this computer. Drafts are kept; nothing is sent twice.";
  } else if (connection.kind === "auth_required") {
    offlineBanner.textContent = "This computer needs this phone to pair again. Open More to pair.";
  } else if (connection.kind === "revoked") {
    offlineBanner.textContent = "This computer revoked this phone. Ask for access again on the PC.";
  } else if (connection.kind === "unreachable") {
    offlineBanner.textContent = "Cannot reach this computer. Check that it is on, awake, online and running Honeycomb.";
  }
  if (identity) computerName.textContent ||= identity.computerName || "Honeycomb computer";
}

function actionMessage(error: unknown, fallback: string) {
  if (error instanceof RemoteApiError) {
    if (error.body.code === "unauthenticated" || error.body.code === "no_access") {
      setConnection({ kind: error.body.code === "no_access" ? "revoked" : "auth_required", message: error.body.message });
    }
    return error.body.message;
  }
  return error instanceof Error ? error.message : fallback;
}

function setConnection(connection: ConnectionState) {
  state.connection = connection;
  renderConnection();
  render();
}

async function withBusy<T>(key: string, run: () => Promise<T>, fallback: string): Promise<T | undefined> {
  if (state.busy.has(key)) return undefined;
  state.busy.add(key);
  state.error = undefined;
  render();
  try {
    return await run();
  } catch (error) {
    state.error = actionMessage(error, fallback);
    return undefined;
  } finally {
    state.busy.delete(key);
    render();
  }
}

/* ------------------------------------------------------------------ pairing */

function pairScreen() {
  const pairing = state.route.name === "pair" ? state.route : undefined;
  const container = node("div", "section");
  container.append(
    node("h2", "section-title", "Pair this phone"),
    Object.assign(node("p", "notice"),
      { textContent: "On your computer, open Honeycomb and choose Settings, then Remote access. Enable it and create a pairing link, then scan it with this phone." }),
  );
  const form = node("form", "card");
  const fields: Array<["endpoint" | "secret" | "deviceName", string, string]> = [
    ["endpoint", "Computer address", identity ? "" : "https://my-pc.tailnet.ts.net"],
    ["secret", "Pairing secret", ""],
    ["deviceName", "Name for this phone", ""],
  ];
  const inputs = new Map<string, HTMLInputElement>();
  for (const [name, label, placeholder] of fields) {
    const field = node("label", "field");
    field.append(node("span", "field-label", label));
    const input = node("input", "input");
    input.name = name;
    input.placeholder = placeholder;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = pairing?.[name] ?? (name === "deviceName" ? "My phone" : "");
    input.disabled = state.busy.has("pair");
    input.addEventListener("input", () => {
      if (state.route.name === "pair") state.route[name] = input.value;
    });
    inputs.set(name, input);
    field.append(input);
    form.append(field);
  }
  const status = node("p", "notice", state.busy.has("pair") ? "Requesting pairing..." : "");
  const submit = node("button", "button button-primary button-block", "Pair with this computer");
  submit.type = "submit";
  submit.disabled = state.busy.has("pair");
  form.append(submit, status);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const endpoint = inputs.get("endpoint")!.value.trim();
    const secret = inputs.get("secret")!.value.trim();
    const deviceName = inputs.get("deviceName")!.value.trim();
    if (!/^https:\/\//.test(endpoint) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(endpoint)) {
      status.textContent = "Enter the https:// address of the computer running Honeycomb.";
      status.classList.add("notice-error");
      return;
    }
    if (!secret) {
      status.textContent = "Paste the pairing secret from the QR link.";
      status.classList.add("notice-error");
      return;
    }
    if (!deviceName) {
      status.textContent = "Give this phone a name so the computer can recognize it.";
      status.classList.add("notice-error");
      return;
    }
    status.classList.remove("notice-error");
    void withBusy("pair", async () => {
      const key = await createDeviceKey();
      const claimed = await fetch(`${endpoint.replace(/\/+$/, "")}/remote/v1/pair/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret, deviceName, publicKey: key.publicKey }),
        credentials: "omit",
        cache: "no-store",
      }).then(async (response) => {
        const body = await response.json().catch(() => undefined) as { error?: RemoteErrorBody } & Record<string, unknown> | undefined;
        if (!response.ok) throw new RemoteApiError(body?.error ?? { code: "internal", message: "The computer refused this pairing.", retryable: false });
        return body as { claimId: string; receipt: string; comparisonCode: string; computerName: string; computerId: string };
      });
      const stored: StoredIdentity = {
        computerId: claimed.computerId,
        computerName: claimed.computerName,
        endpoint,
        deviceId: `pending-${claimed.claimId}`,
        origin: location.origin,
        createdAt: new Date().toISOString(),
        privateKey: key.privateKey,
      };
      identity = stored;
      await saveIdentity(stored);
      if (state.route.name === "pair") state.route.secret = undefined;
      // The comparison screen is rendered from state, so a re-render keeps it.
      state.pendingClaim = {
        claimId: claimed.claimId, receipt: claimed.receipt,
        code: claimed.comparisonCode, computerName: claimed.computerName,
      };
      state.claimStatus = "Waiting for approval on the computer…";
      render();
      void pollClaim();
    }, "This phone could not pair with the computer.");
  });
  container.append(form);
  if (state.error) container.append(node("p", "notice notice-error", state.error));
  return container;
}

/** The code the owner compares on both screens, before the computer grants anything. */
function comparisonScreen() {
  const claim = state.pendingClaim!;
  const container = node("div", "section");
  container.append(
    node("h2", "section-title", "Confirm the code"),
    node("p", "notice", `Compare this code with the one shown on ${claim.computerName}, then approve this phone there.`),
    node("p", "pair-code", claim.code),
    node("p", "notice", COMPARISON_PROMPT),
    node("p", state.claimStatus?.includes("expired") || state.claimStatus?.includes("rejected") ? "notice notice-error" : "notice",
      state.claimStatus ?? "Waiting for approval on the computer…"),
    button("Check again", { className: "button-block", onClick: () => { void pollClaim(); } }),
    button("Start over", {
      onClick: () => {
        state.pendingClaim = undefined;
        state.claimStatus = undefined;
        void forgetIdentity();
        identity = undefined;
        render();
      },
    }),
  );
  return container;
}

async function pollClaim() {
  const claim = state.pendingClaim;
  const endpoint = identity?.endpoint;
  if (!claim || !endpoint) return;
  try {
    const response = await fetch(`${endpoint.replace(/\/+$/, "")}/remote/v1/pair/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ claimId: claim.claimId, receipt: claim.receipt }),
      credentials: "omit",
      cache: "no-store",
    });
    const body = await response.json() as { status?: string; deviceId?: string; error?: RemoteErrorBody };
    if (!response.ok) {
      state.claimStatus = body.error?.message ?? "This pairing request has expired. Create a new link on the computer.";
      render();
      return;
    }
    if (body.status === "approved" && body.deviceId && identity) {
      identity = { ...identity, deviceId: body.deviceId };
      await saveIdentity(identity);
      state.pendingClaim = undefined;
      state.claimStatus = undefined;
      // Paired: leave the pairing screen and open the computer.
      state.route = { name: "tabs" };
      render();
      await connect();
      return;
    }
    if (body.status === "rejected") {
      state.claimStatus = "The computer rejected this pairing.";
      await forgetIdentity();
      identity = undefined;
      render();
      return;
    }
    state.claimStatus = "Waiting for approval on the computer…";
    render();
    // Keep polling only while this claim is still the one on screen.
    setTimeout(() => { if (state.pendingClaim?.claimId === claim.claimId) void pollClaim(); }, 2_500);
  } catch {
    state.claimStatus = "Waiting for this computer to answer…";
    render();
    setTimeout(() => { if (state.pendingClaim?.claimId === claim.claimId) void pollClaim(); }, 4_000);
  }
}

/* --------------------------------------------------------------- connecting */

async function connect() {
  if (!identity?.privateKey) {
    setConnection({ kind: "idle" });
    return;
  }
  api?.close();
  const current = identity;
  api = createRemoteApi({
    endpoint: current.endpoint,
    origin: current.origin,
    deviceId: current.deviceId,
    computerId: current.computerId,
    sign: (fields) => signChallenge(current.privateKey!, fields),
    onState: (connection) => setConnection(connection),
    onEvent: (event) => applyEvent(event),
    onResync: (reason) => { void refresh(reason); },
  });
  setConnection({ kind: "connecting" });
  try {
    const snapshot = await api.open();
    state.snapshot = snapshot;
    setConnection({ kind: "connected", device: snapshot.device });
  } catch (error) {
    const message = actionMessage(error, "Cannot reach this computer.");
    const code = error instanceof RemoteApiError ? error.body.code : "internal";
    if (code === "no_access") setConnection({ kind: "revoked", message });
    else if (code === "unauthenticated") setConnection({ kind: "auth_required", message });
    else {
      setConnection({ kind: "unreachable", message });
      // A PC that is asleep or offline is retried quietly, never assumed gone.
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => { void connect(); }, 15_000);
    }
  }
}

async function refresh(reason?: string) {
  if (!api) return;
  try {
    const snapshot = await api.snapshot();
    state.snapshot = snapshot;
    // Resume the stream from the snapshot's watermark, never from a stale cursor.
    api.setCursor(snapshot.watermark);
    if (reason === "revoked") setConnection({ kind: "revoked", message: "This computer revoked this phone." });
    else setConnection({ kind: "connected", device: snapshot.device });
  } catch (error) {
    actionMessage(error, "Could not refresh this computer.");
    render();
  }
}

/** Applies one ordered event. A delta only touches the run it names. */
function applyEvent(event: RemoteEventEnvelope) {
  if (!state.snapshot || event.serverEpoch !== state.snapshot.serverEpoch) {
    void refresh();
    return;
  }
  const payload = event.payload;
  if (event.resourceType === "run" && typeof payload.runId === "string") {
    const run = state.snapshot.runs.find((entry) => entry.id === payload.runId);
    if (run) {
      run.revision = event.resourceRevision;
      if (typeof payload.status === "string") run.status = payload.status as RemoteRunSummary["status"];
      if (typeof payload.delta === "string") {
        const key = String(payload.sequence ?? event.sequence);
        const previous = state.liveText.get(`${run.id}:${key}`) ?? "";
        state.liveText.set(`${run.id}:${key}`, (previous + payload.delta).slice(-200_000));
      }
    }
    if (state.openConversation === run?.conversationId) render();
    else if (state.tab === "home" || state.tab === "chats") render();
    return;
  }
  if (event.resourceType === "execution" && typeof payload.executionId === "string") {
    if (state.openExecution === payload.executionId || state.tab === "graphs") void refresh();
    return;
  }
  if (event.resourceType === "workflow" && typeof payload.workflowId === "string") {
    if (state.openWorkflow === payload.workflowId || state.tab === "graphs") void refresh();
    return;
  }
  if (event.resourceType === "worktree") {
    if (state.tab === "review") void refresh();
    return;
  }
  if (event.resourceType === "device" || event.resourceType === "computer") {
    setConnection({ kind: "revoked", message: "This computer turned Remote access off." });
  }
}

/* ------------------------------------------------------------------- screens */

function projectName(projectId: string | undefined) {
  if (!projectId) return "No project";
  return state.snapshot?.projects.find((project) => project.id === projectId)?.name ?? "Unknown project";
}

function render() {
  renderConnection();
  for (const tab of document.querySelectorAll<HTMLElement>(".tab")) {
    if (tab.dataset.tab === state.tab && state.route.name === "tabs") tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  if (state.route.name === "pair") {
    view.replaceChildren(state.pendingClaim ? comparisonScreen() : pairScreen());
    return;
  }
  if (!identity?.privateKey) {
    view.replaceChildren(unpaired());
    return;
  }
  if (state.connection.kind === "auth_required") {
    view.replaceChildren(needsPairing());
    return;
  }
  if (state.connection.kind === "revoked") {
    view.replaceChildren(revoked());
    return;
  }
  if (!state.snapshot) {
    view.replaceChildren(node("p", "empty", state.connection.kind === "connecting" ? "Connecting to this computer…"
      : "Cannot reach this computer. Check that it is on, awake, online and running Honeycomb."));
    return;
  }
  if (state.route.name === "chat") {
    view.replaceChildren(chatScreen(state.route.conversationId));
    return;
  }
  if (state.route.name === "execution") {
    view.replaceChildren(executionScreen(state.route.id));
    return;
  }
  if (state.route.name === "review") {
    view.replaceChildren(reviewScreen(state.route.worktreeId));
    return;
  }
  const screens: Record<Tab, () => HTMLElement> = { home: homeScreen, chats: chatsScreen, graphs: graphsScreen, review: reviewTab, more: moreScreen };
  view.replaceChildren(screens[state.tab]());
}

function unpaired() {
  const container = node("div", "section");
  container.append(
    node("p", "empty", "This phone is not paired with a computer yet."),
    button("Pair this phone", { className: "button-primary button-block", onClick: () => { state.route = { name: "pair" }; render(); } }),
  );
  return container;
}

function needsPairing() {
  const container = node("div", "section");
  container.append(
    node("p", "empty", "This computer no longer recognizes this phone. Pair it again from the computer's Remote access settings."),
    button("Pair again", {
      className: "button-primary button-block",
      onClick: () => { void forgetIdentity(); identity = undefined; state.route = { name: "pair" }; render(); },
    }),
  );
  return container;
}

function revoked() {
  const container = node("div", "section");
  container.append(
    node("p", "empty", "This computer revoked this phone's access. Ask the owner to approve it again in Remote access settings."),
    button("Try again", { className: "button-block", onClick: () => { void connect(); } }),
  );
  return container;
}

function homeScreen() {
  const snapshot = state.snapshot!;
  const container = node("div");
  const active = snapshot.runs.filter((run) => run.status === "running" || run.status === "stopping");
  const waiting = snapshot.workflows.filter((run) => run.waiting);
  const approvals = snapshot.executions.flatMap((execution) => execution.approvals.map((approval) => ({ execution, approval })));

  container.append(headerCard());
  if (snapshot.hostBusy) {
    container.append(node("p", "notice", "This computer is running a workflow. Finish or stop it before starting another task."));
  }

  const work = node("section", "section");
  work.append(node("h2", "section-title", "Active work"));
  if (!active.length) work.append(node("p", "card-meta", "No task is running on this computer."));
  for (const run of active) {
    const card = node("div", "card");
    card.append(node("p", "card-title", run.prompt.split("\n")[0] || "Task"), node("p", "card-meta", `${run.providerName} · ${projectName(run.projectId)}`));
    card.append(statusPill(run.status));
    const actions = node("div", "card-actions");
    actions.append(button("Open", { className: "button-small", onClick: () => { state.openConversation = run.conversationId; state.route = { name: "chat", conversationId: run.conversationId }; render(); } }));
    actions.append(button("Stop", {
      className: "button-small button-danger",
      disabled: state.busy.has(`stop:${run.id}`),
      onClick: () => { void stopRun(run.id); },
    }));
    card.append(actions);
    work.append(card);
  }
  container.append(work);

  if (approvals.length || waiting.length) {
    const needs = node("section", "section");
    needs.append(node("h2", "section-title", "Waiting for you"));
    for (const { execution, approval } of approvals) {
      const card = node("div", "card");
      card.append(
        node("p", "card-title", `${approval.from} wants to delegate`),
        node("p", "card-meta", `to ${approval.to} · ${execution.name}`),
        node("p", "message-text", approval.task),
      );
      const actions = node("div", "card-actions");
      actions.append(button("Approve", {
        className: "button-small button-primary",
        onClick: () => { void decideApproval(execution.id, approval.id, true); },
      }));
      actions.append(button("Reject", { className: "button-small", onClick: () => { void decideApproval(execution.id, approval.id, false); } }));
      card.append(actions);
      needs.append(card);
    }
    for (const workflow of waiting) {
      const card = node("div", "card");
      card.append(node("p", "card-title", workflow.name), node("p", "card-meta", workflow.waiting!.kind === "question" ? "Smart has a question" : "Waiting"));
      if (workflow.waiting!.question) card.append(node("p", "message-text", workflow.waiting!.question));
      const actions = node("div", "card-actions");
      actions.append(button("Answer", { className: "button-small", onClick: () => { state.openWorkflow = workflow.id; state.tab = "graphs"; render(); } }));
      card.append(actions);
      needs.append(card);
    }
    container.append(needs);
  }

  const recent = node("section", "section");
  recent.append(node("h2", "section-title", "Recent"));
  const finished = snapshot.conversations.slice(0, 5);
  if (!finished.length) recent.append(node("p", "card-meta", "No chats yet."));
  for (const conversation of finished) {
    const item = node("button", "list-item");
    item.type = "button";
    const main = node("div", "list-item-main");
    main.append(node("p", "list-item-title", conversation.title), node("p", "list-item-meta", `${conversation.providerName} · ${relativeTime(conversation.updatedAt)}`));
    item.append(main, statusPill(conversation.status));
    item.addEventListener("click", () => {
      state.openConversation = conversation.id;
      state.route = { name: "chat", conversationId: conversation.id };
      render();
    });
    recent.append(item);
  }
  container.append(recent);
  return container;
}

function headerCard() {
  const snapshot = state.snapshot!;
  const card = node("div", "card");
  card.append(node("p", "card-title", snapshot.computerName));
  const grants = snapshot.device.grants;
  card.append(node("p", "card-meta",
    `${grants.tier} access · ${grants.projectIds.length} ${grants.projectIds.length === 1 ? "project" : "projects"} · ${snapshot.connectors.filter((connector) => connector.remote).length} connectors ready`));
  if (snapshot.device.grants.tier === "view") {
    card.append(node("p", "notice", "This phone can follow work but not start or approve it. Change that on the computer."));
  }
  return card;
}

function chatsScreen() {
  const snapshot = state.snapshot!;
  const container = node("div");
  const canOperate = snapshot.device.grants.tier !== "view";
  const newCard = node("section", "section");
  newCard.append(node("h2", "section-title", "New task"));
  const form = node("form", "card");
  const projectField = node("label", "field");
  projectField.append(node("span", "field-label", "Project"));
  const projectSelect = node("select", "select");
  for (const project of snapshot.projects) {
    const option = node("option", undefined, project.name);
    option.value = project.id;
    projectSelect.append(option);
  }
  projectField.append(projectSelect);
  const connectorField = node("label", "field");
  connectorField.append(node("span", "field-label", "Connector"));
  const connectorSelect = node("select", "select");
  for (const connector of snapshot.connectors.filter((entry) => entry.remote)) {
    const option = node("option", undefined, connector.name);
    option.value = connector.id;
    connectorSelect.append(option);
  }
  connectorField.append(connectorSelect);
  const modeField = node("label", "field");
  modeField.append(node("span", "field-label", "Access"));
  const modeSelect = node("select", "select");
  for (const [value, label] of [["review", "Read-only review"], ["edit", "Edit in a worktree"]] as const) {
    const option = node("option", undefined, label);
    option.value = value;
    modeSelect.append(option);
  }
  modeField.append(modeSelect);
  const taskField = node("label", "field");
  taskField.append(node("span", "field-label", "Task"));
  const taskInput = node("textarea", "textarea");
  taskInput.placeholder = "Describe the change or question for this project.";
  taskInput.maxLength = 8_000;
  taskField.append(taskInput);
  form.append(projectField, connectorField, modeField, taskField);

  const connectorNote = node("p", "notice");
  const updateNote = () => {
    const selected = snapshot.connectors.find((connector) => connector.id === connectorSelect.value);
    connectorNote.textContent = selected?.edit ? "" : "This connector reviews only; it cannot edit in a worktree.";
  };
  connectorSelect.addEventListener("change", updateNote);
  updateNote();
  form.append(connectorNote);

  if (!snapshot.projects.length) {
    form.append(node("p", "notice", "No project is granted to this phone. Add one on the computer in Remote access settings."));
  }
  if (!snapshot.connectors.some((connector) => connector.remote)) {
    form.append(node("p", "notice", "No connector on this computer can be run from a phone yet."));
  }
  const submit = node("button", "button button-primary button-block", "Send task");
  submit.type = "submit";
  submit.disabled = !canOperate || !snapshot.projects.length;
  form.append(submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void withBusy("start", async () => {
      const prompt = taskInput.value.trim();
      if (!prompt) return;
      await startTask({
        projectId: projectSelect.value,
        providerId: connectorSelect.value,
        edit: modeSelect.value === "edit",
        prompt,
      });
      taskInput.value = "";
    }, "This task was not started.");
  });
  newCard.append(form);
  container.append(newCard);

  const list = node("section", "section");
  list.append(node("h2", "section-title", "Chats"));
  if (!snapshot.conversations.length) list.append(node("p", "card-meta", "No chats on this computer yet."));
  for (const conversation of snapshot.conversations) {
    const item = node("button", "list-item");
    item.type = "button";
    const main = node("div", "list-item-main");
    main.append(
      node("p", "list-item-title", conversation.title),
      node("p", "list-item-meta", `${conversation.providerName} · ${projectName(conversation.projectId)} · ${relativeTime(conversation.updatedAt)}`),
    );
    item.append(main, statusPill(conversation.status));
    item.addEventListener("click", () => {
      state.openConversation = conversation.id;
      state.route = { name: "chat", conversationId: conversation.id };
      render();
    });
    list.append(item);
  }
  container.append(list);
  if (state.error) container.append(node("p", "notice notice-error", state.error));
  return container;
}

/**
 * Sends one command under an id chosen here. If the reply is lost after the computer
 * acted, the recorded operation is read back instead of the action being repeated.
 */
async function sendCommand(
  command: RemoteCommandName, payload: Record<string, unknown>,
): Promise<{ resourceId?: string; status: string }> {
  if (!api) throw new Error("This phone is not connected.");
  const commandId = crypto.randomUUID().replace(/-/g, "");
  try {
    return await api.command({ commandId, command, payload });
  } catch (error) {
    // Only an unknown outcome is reconciled; a definite refusal is reported as it is.
    if (error instanceof RemoteApiError && error.body.code !== "internal") throw error;
    const operation = await api.operation(commandId).catch(() => undefined);
    if (operation && operation.status !== "failed") return operation;
    throw error;
  }
}

async function startTask(input: { projectId: string; providerId: string; edit: boolean; prompt: string }) {
  const operation = await sendCommand("startRun", {
    projectId: input.projectId,
    providerId: input.providerId,
    prompt: input.prompt,
    mode: "code",
    edit: input.edit,
  });
  announce("Task sent to the computer.");
  await refresh();
  if (operation.resourceId) {
    const run = state.snapshot?.runs.find((entry) => entry.id === operation.resourceId);
    if (run) {
      state.openConversation = run.conversationId;
      state.route = { name: "chat", conversationId: run.conversationId };
      render();
    }
  }
}

async function stopRun(runId: string) {
  await withBusy(`stop:${runId}`, async () => {
    await sendCommand("stopRun", { runId });
    announce("Stop requested.");
    await refresh();
  }, "This task could not be stopped.");
}

async function decideApproval(executionId: string, approvalId: string, approve: boolean) {
  await withBusy(`approval:${approvalId}`, async () => {
    await sendCommand("decideGraphApproval", { executionId, approvalId, approve });
    announce(approve ? "Delegation approved." : "Delegation rejected.");
    await refresh();
  }, "That decision was not sent.");
}

function chatScreen(conversationId: string) {
  const snapshot = state.snapshot!;
  const turns = snapshot.runs.filter((run) => run.conversationId === conversationId)
    .sort((a, b) => a.turnIndex - b.turnIndex);
  const container = node("div");
  const back = button("Back", { className: "button-small", onClick: () => { state.route = { name: "tabs" }; state.openConversation = undefined; render(); } });
  container.append(back);
  if (!turns.length) {
    container.append(node("p", "empty", "This chat is no longer on the computer."));
    return container;
  }
  const first = turns[0]!;
  const last = turns.at(-1)!;
  const heading = node("section", "section");
  heading.append(node("h2", "card-title", first.prompt.split("\n")[0] || "Chat"));
  heading.append(node("p", "card-meta", `${first.providerName} · ${projectName(first.projectId)}`));
  heading.append(statusPill(last.status));
  container.append(heading);

  const transcript = node("div", "transcript");
  for (const turn of turns) {
    transcript.append(messageBlock("You", turn.prompt, "message-user"));
    if (turn.status === "running") {
      const live = [...state.liveText.entries()].filter(([key]) => key.startsWith(`${turn.id}:`))
        .sort(([a], [b]) => Number(a.split(":")[1]) - Number(b.split(":")[1]))
        .map(([, text]) => text).join("\n\n");
      if (live) transcript.append(messageBlock(turn.providerName, live, "message-assistant"));
      else transcript.append(node("p", "card-meta", "Waiting for the first reply…"));
    } else {
      const detail = state.liveText.get(`detail:${turn.id}`);
      if (detail) transcript.append(renderTranscript(detail));
      else void loadTranscript(turn.id);
    }
    if (turn.worktreeId) {
      const card = node("div", "card");
      card.append(node("p", "card-meta", "This chat has an editing worktree."));
      card.append(button("Review changes", {
        className: "button-small",
        onClick: () => { state.route = { name: "review", worktreeId: turn.worktreeId! }; render(); },
      }));
      transcript.append(card);
    }
  }
  container.append(transcript);

  const canOperate = snapshot.device.grants.tier !== "view";
  const composer = node("form", "composer");
  const input = node("textarea", "textarea");
  input.placeholder = last.status === "running" ? "This task is still running." : "Ask a follow-up.";
  input.maxLength = 8_000;
  const key = draftKey(conversationId);
  input.value = state.drafts.get(key) ?? "";
  input.addEventListener("input", () => {
    state.drafts.set(key, input.value);
    // A draft is saved locally so a reload or a phone call never loses it.
    void saveDraft({ id: key, text: input.value, updatedAt: new Date().toISOString() });
  });
  const send = node("button", "button button-primary button-block", last.status === "running" ? "Task running" : "Send follow-up");
  send.type = "submit";
  send.disabled = last.status === "running" || !canOperate;
  composer.append(input, send);
  composer.addEventListener("submit", (event) => {
    event.preventDefault();
    void withBusy("follow-up", async () => {
      const prompt = input.value.trim();
      if (!prompt) return;
      await sendCommand("startRun", {
        projectId: first.projectId,
        providerId: first.providerId,
        prompt,
        mode: first.mode,
        edit: first.edit,
        conversationId,
      });
      input.value = "";
      state.drafts.delete(key);
      await deleteDraft(key);
      announce("Follow-up sent.");
      await refresh();
    }, "This follow-up was not sent.");
  });
  container.append(composer);
  if (state.error) container.append(node("p", "notice notice-error", state.error));
  return container;
}

function messageBlock(role: string, text: string, className: string) {
  const block = node("div", `message ${className}`);
  block.append(node("p", "message-role", role), node("p", "message-text", text));
  return block;
}

function renderTranscript(json: string) {
  const wrapper = node("div", "transcript");
  let events: RemoteRunDetail["events"];
  try {
    events = JSON.parse(json) as RemoteRunDetail["events"];
  } catch {
    return wrapper;
  }
  for (const event of events) {
    if (!event.text) continue;
    const className = event.type === "message" ? "message-assistant"
      : event.type === "error" ? "message-error"
      : "message-tool";
    const block = node("div", `message ${className}`);
    block.append(node("p", "message-role", event.type.replace(/_/g, " ")));
    const text = node("p", event.type === "tool_call" || event.type === "tool_result" ? "message-text message-code" : "message-text", event.text);
    block.append(text);
    wrapper.append(block);
  }
  return wrapper;
}

/** Transcripts are fetched once per turn; a failure is not retried on every render. */
const transcriptRequests = new Set<string>();

async function loadTranscript(runId: string) {
  if (!api || transcriptRequests.has(runId)) return;
  transcriptRequests.add(runId);
  try {
    const detail = await api.run(runId);
    state.liveText.set(`detail:${runId}`, JSON.stringify(detail.events));
    if (state.route.name === "chat") render();
  } catch (error) {
    // A transcript that cannot be read shows nothing rather than a false claim.
    state.liveText.set(`detail:${runId}`, "[]");
    state.error = actionMessage(error, "Could not read this reply.");
    render();
  }
}

function graphsScreen() {
  const snapshot = state.snapshot!;
  const container = node("div");
  const executions = node("section", "section");
  executions.append(node("h2", "section-title", "Active graph runs"));
  if (!snapshot.executions.length) executions.append(node("p", "card-meta", "No graph runs on this computer."));
  for (const execution of snapshot.executions) {
    const card = node("div", "card");
    card.append(node("p", "card-title", execution.name), node("p", "card-meta", `${projectName(execution.projectId)} · ${relativeTime(execution.startedAt)}`));
    card.append(statusPill(execution.status));
    const agents = node("ul", "list");
    for (const agent of execution.agents) {
      const row = node("li", "list-item");
      const main = node("div", "list-item-main");
      main.append(node("p", "list-item-title", agent.name));
      if (agent.dependsOn.length) main.append(node("p", "list-item-meta", `after ${agent.dependsOn.join(", ")}`));
      row.append(main, statusPill(agent.status));
      agents.append(row);
    }
    card.append(agents);
    const actions = node("div", "card-actions");
    actions.append(button("Open", { className: "button-small", onClick: () => { state.route = { name: "execution", id: execution.id }; render(); } }));
    actions.append(button("Stop", { className: "button-small button-danger", onClick: () => { void stopExecution(execution.id); } }));
    card.append(actions);
    executions.append(card);
  }
  container.append(executions);

  const saved = node("section", "section");
  saved.append(node("h2", "section-title", "Saved graphs"));
  if (!snapshot.graphs.length) saved.append(node("p", "card-meta", "No saved graphs on this computer."));
  for (const graph of snapshot.graphs) {
    const card = node("div", "card");
    card.append(node("p", "card-title", graph.name), node("p", "card-meta", `${graph.agents} agents`));
    if (graph.description) card.append(node("p", "notice", graph.description));
    const actions = node("div", "card-actions");
    actions.append(button("Run", { className: "button-small button-primary", onClick: () => { void startGraph(graph.id); } }));
    card.append(actions);
    saved.append(card);
  }
  container.append(saved);

  const workflows = node("section", "section");
  workflows.append(node("h2", "section-title", "Smart and saved workflows"));
  if (!snapshot.workflows.length) workflows.append(node("p", "card-meta", "No workflows on this computer."));
  for (const workflow of snapshot.workflows) {
    const card = node("div", "card");
    card.append(node("p", "card-title", workflow.name), node("p", "card-meta", `${workflow.smart ? "Smart" : "Saved workflow"} · ${relativeTime(workflow.startedAt)}`));
    card.append(statusPill(workflow.status));
    const steps = node("ul", "list");
    for (const step of workflow.steps) {
      const row = node("li", "list-item");
      const main = node("div", "list-item-main");
      main.append(node("p", "list-item-title", step.title));
      row.append(main, statusPill(step.status));
      steps.append(row);
    }
    card.append(steps);
    if (workflow.waiting?.question) card.append(node("p", "message-text", workflow.waiting.question));
    if (workflow.reply) card.append(node("p", "message-text", workflow.reply.slice(0, 2_000)));
    if (workflow.waiting?.kind === "question") {
      const answer = node("textarea", "textarea");
      answer.placeholder = "Answer Smart";
      const send = button("Send answer", {
        className: "button-small button-primary",
        onClick: () => { void answerSmart(workflow.id, answer.value); },
      });
      card.append(answer, send);
    }
    if (workflow.status === "waiting" && !workflow.waiting) {
      card.append(button("Resume", { className: "button-small button-primary", onClick: () => { void resumeSmart(workflow.id); } }));
    }
    workflows.append(card);
  }
  container.append(workflows);
  if (state.error) container.append(node("p", "notice notice-error", state.error));
  return container;
}

async function stopExecution(executionId: string) {
  await withBusy(`stop-execution:${executionId}`, async () => {
    await api!.command({ command: "stopGraph", payload: { executionId } });
    announce("Graph stop requested.");
    await refresh();
  }, "This graph could not be stopped.");
}

async function startGraph(graphId: string) {
  await withBusy(`start-graph:${graphId}`, async () => {
    const snapshot = state.snapshot!;
    const graph = snapshot.graphs.find((entry) => entry.id === graphId);
    if (!graph) return;
    const project = snapshot.projects[0];
    if (!project) {
      state.error = "This phone has no project granted for this graph.";
      return;
    }
    await api!.command({ command: "startGraph", payload: { graphId, projectId: project.id, tasks: {} } });
    announce("Graph start requested.");
    await refresh();
  }, "This graph was not started.");
}

async function answerSmart(workflowId: string, answer: string) {
  if (!answer.trim()) return;
  await withBusy(`answer:${workflowId}`, async () => {
    await api!.command({ command: "answerSmart", payload: { runId: workflowId, answer } });
    announce("Answer sent.");
    await refresh();
  }, "That answer was not sent.");
}

async function resumeSmart(workflowId: string) {
  await withBusy(`resume:${workflowId}`, async () => {
    await api!.command({ command: "resumeSmart", payload: { runId: workflowId } });
    await refresh();
  }, "This workflow was not resumed.");
}

function executionScreen(id: string) {
  const execution = state.snapshot!.executions.find((entry) => entry.id === id);
  const container = node("div");
  container.append(button("Back", { className: "button-small", onClick: () => { state.route = { name: "tabs" }; render(); } }));
  if (!execution) {
    container.append(node("p", "empty", "This graph run is no longer on the computer."));
    return container;
  }
  container.append(node("h2", "card-title", execution.name), node("p", "card-meta", projectName(execution.projectId)));
  container.append(statusPill(execution.status));
  for (const agent of execution.agents) {
    const card = node("div", "card");
    card.append(node("p", "card-title", agent.name), statusPill(agent.status));
    if (agent.task) card.append(node("p", "message-text", agent.task));
    if (agent.result) card.append(node("p", "message-text", agent.result));
    if (agent.error) card.append(node("p", "notice notice-error", agent.error));
    if (/failed|blocked|cancelled/.test(agent.status)) {
      card.append(button("Retry", { className: "button-small", onClick: () => { void retryAgent(execution.id, agent.id); } }));
    }
    container.append(card);
  }
  const events = node("section", "section");
  events.append(node("h2", "section-title", "Activity"));
  for (const event of execution.events) {
    events.append(node("p", "card-meta", `${relativeTime(event.at)} · ${event.text}`));
  }
  container.append(events);
  return container;
}

async function retryAgent(executionId: string, agentId: string) {
  await withBusy(`retry:${agentId}`, async () => {
    await api!.command({ command: "retryGraphAgent", payload: { executionId, agentId } });
    await refresh();
  }, "This agent was not retried.");
}

function reviewTab() {
  const snapshot = state.snapshot!;
  const container = node("div");
  const worktrees = snapshot.worktrees.filter((worktree) => worktree.reviewReady);
  container.append(node("h2", "section-title", "Worktrees"));
  if (!worktrees.length) container.append(node("p", "card-meta", "No worktree is waiting for review."));
  for (const worktree of worktrees) {
    const card = node("div", "card");
    card.append(
      node("p", "card-title", worktree.branch),
      node("p", "card-meta", `${projectName(worktree.projectId)} · ${worktree.changedFiles} changed ${worktree.changedFiles === 1 ? "file" : "files"}`),
      statusPill(worktree.state),
    );
    card.append(button("Review diff", {
      className: "button-small button-primary",
      onClick: () => { state.route = { name: "review", worktreeId: worktree.id }; render(); },
    }));
    container.append(card);
  }
  if (state.error) container.append(node("p", "notice notice-error", state.error));
  return container;
}

function reviewScreen(worktreeId: string) {
  const container = node("div");
  container.append(button("Back", { className: "button-small", onClick: () => { state.route = { name: "tabs" }; render(); } }));
  const review = state.review;
  if (!review || review.worktreeId !== worktreeId) {
    void loadReview(worktreeId);
    container.append(node("p", "empty", "Reading the current changes from this computer…"));
    return container;
  }
  container.append(node("h2", "card-title", review.branch), node("p", "card-meta", `Target commit ${review.targetCommit.slice(0, 10)}`));
  if (review.truncated) {
    container.append(node("p", "notice", "This diff is only part of the change. Review the rest on the computer before applying."));
  }
  for (const file of review.files) {
    const block = node("div", "diff-file");
    block.append(node("p", "diff-file-name", `${file.status} ${file.path}${file.truncated ? " (truncated)" : ""}`));
    const pre = node("pre", "diff");
    for (const line of file.patch.split("\n")) {
      const span = node("span", line.startsWith("+") && !line.startsWith("+++") ? "diff-add"
        : line.startsWith("-") && !line.startsWith("---") ? "diff-del" : undefined, `${line}\n`);
      pre.append(span);
    }
    block.append(pre);
    container.append(block);
  }
  if (!review.files.length) container.append(node("p", "card-meta", "This worktree has no changed files."));
  const actions = node("div", "card-actions");
  const canReview = state.snapshot!.device.grants.tier === "review";
  actions.append(button("Apply reviewed changes", {
    className: "button-primary",
    disabled: !canReview || !review.files.length || state.busy.has("apply"),
    onClick: () => { void applyReview(review); },
  }));
  actions.append(button("Keep worktree", {
    disabled: !canReview,
    onClick: () => { void keepWorktree(worktreeId); },
  }));
  actions.append(button("Discard worktree", {
    className: "button-danger",
    disabled: !canReview,
    onClick: () => { void discardWorktree(worktreeId); },
  }));
  actions.append(button("Refresh review", { onClick: () => { reviewRequests.delete(worktreeId); void loadReview(worktreeId, true); } }));
  container.append(actions);
  if (!canReview) container.append(node("p", "notice", "This phone can review but not apply. Change that on the computer."));
  if (state.error) container.append(node("p", "notice notice-error", state.error));
  return container;
}

/** A review is fetched once per worktree; refreshing is an explicit action. */
const reviewRequests = new Set<string>();

async function loadReview(worktreeId: string, force = false) {
  if (!api || (reviewRequests.has(worktreeId) && !force)) return;
  reviewRequests.add(worktreeId);
  try {
    state.review = await api.review(worktreeId);
  } catch (error) {
    state.error = actionMessage(error, "Could not read this worktree.");
  }
  render();
}

async function applyReview(review: RemoteReview) {
  await withBusy("apply", async () => {
    // The token belongs to the review just shown; a stale token is refused, never retried.
    await sendCommand("applyWorktree", { worktreeId: review.worktreeId, token: review.token });
    announce("Changes applied on the computer.");
    state.review = undefined;
    await refresh();
    state.route = { name: "tabs" };
    render();
  }, "These changes were not applied.");
}

async function keepWorktree(worktreeId: string) {
  await withBusy("keep", async () => {
    await sendCommand("keepWorktree", { worktreeId });
    announce("Worktree kept.");
    await refresh();
  }, "This worktree was not kept.");
}

async function discardWorktree(worktreeId: string) {
  if (!confirm("Discard this worktree? Honeycomb deletes its folder and the branch it created.")) return;
  await withBusy("discard", async () => {
    await sendCommand("discardWorktree", { worktreeId });
    announce("Worktree discarded.");
    state.review = undefined;
    await refresh();
    state.route = { name: "tabs" };
    render();
  }, "This worktree was not discarded.");
}

function moreScreen() {
  const snapshot = state.snapshot!;
  const container = node("div");
  const connection = node("section", "section");
  connection.append(node("h2", "section-title", "Connection"));
  const card = node("div", "card");
  card.append(
    node("p", "card-title", snapshot.computerName),
    node("p", "card-meta", `This phone: ${snapshot.device.name}`),
    node("p", "card-meta", `Access: ${snapshot.device.grants.tier}`),
    node("p", "card-meta", `Projects: ${snapshot.projects.map((project) => project.name).join(", ") || "none"}`),
  );
  card.append(button("Reconnect", { className: "button-small", onClick: () => { void connect(); } }));
  connection.append(card);
  container.append(connection);

  if (snapshot.capabilities.unavailable.length) {
    const limits = node("section", "section");
    limits.append(node("h2", "section-title", "What this phone cannot do"));
    for (const entry of snapshot.capabilities.unavailable) {
      limits.append(node("p", "card-meta", `${entry.feature.replace(/^connector:/, "")}: ${entry.reason}`));
    }
    container.append(limits);
  }

  const usage = node("section", "section");
  usage.append(node("h2", "section-title", "Usage"));
  if (state.usage) {
    if (!state.usage.windows.length) usage.append(node("p", "card-meta", "This computer reports no readable allowance."));
    for (const window of state.usage.windows) {
      usage.append(node("p", "card-meta",
        `${window.connector}: ${window.label} ${window.remaining}${window.unit === "percent" ? "%" : ` ${window.unit}`}${window.source ? ` (${window.source})` : ""}`));
    }
    if (state.usage.unknown.length) usage.append(node("p", "card-meta", `Unknown: ${state.usage.unknown.join(", ")}`));
  } else {
    usage.append(button("Show usage", { className: "button-small", onClick: () => { void loadUsage(); } }));
  }
  container.append(usage);

  const install = node("section", "section");
  install.append(node("h2", "section-title", "Install this app"));
  install.append(node("p", "card-meta",
    "On iPhone, open this page in Safari, tap Share, then Add to Home Screen. On Android, open the browser menu and choose Install app."));
  container.append(install);

  const forget = node("section", "section");
  forget.append(node("h2", "section-title", "This phone"));
  forget.append(node("p", "card-meta", "Forgetting removes the device key from this phone. The computer keeps its record until you revoke it there."));
  forget.append(button("Forget this computer", {
    className: "button-danger",
    onClick: () => {
      if (!confirm("Forget this computer on this phone? You will need to pair again.")) return;
      void (async () => {
        api?.close();
        await forgetIdentity();
        identity = undefined;
        state.snapshot = undefined;
        state.route = { name: "pair" };
        setConnection({ kind: "idle" });
      })();
    },
  }));
  container.append(forget);
  return container;
}

async function loadUsage() {
  if (!api) return;
  try {
    state.usage = await api.usage();
    render();
  } catch (error) {
    state.error = actionMessage(error, "Could not read usage.");
    render();
  }
}

/* -------------------------------------------------------------- boot & shell */

function parseHash(): { route: Route } {
  const hash = location.hash.replace(/^#\/?/, "");
  if (!hash) return { route: { name: "tabs" } };
  const [name, query] = hash.split("?");
  const params = new URLSearchParams(query ?? "");
  if (name === "pair") {
    return { route: { name: "pair", computerId: params.get("c") ?? undefined, endpoint: params.get("e") ?? undefined, secret: params.get("s") ?? undefined } };
  }
  return { route: { name: "tabs" } };
}

async function boot() {
  const parsed = parseHash();
  if (parsed.route.name === "pair") {
    state.route = parsed.route;
    // Keep fields only in memory; clear the secret before awaiting browser storage.
    history.replaceState(null, "", `${location.pathname}${location.search}`);
  }
  for (const tab of document.querySelectorAll<HTMLElement>(".tab")) {
    tab.addEventListener("click", () => {
      state.tab = tab.dataset.tab as Tab;
      state.route = { name: "tabs" };
      state.error = undefined;
      render();
      view.scrollTop = 0;
    });
  }
  const drafts = await loadDrafts();
  for (const draft of drafts) state.drafts.set(draft.id, draft.text);
  identity = await loadIdentity();
  if (parsed.route.name === "pair") {
    render();
    return;
  }
  render();
  if (identity?.privateKey) await connect();
  void registerServiceWorker();
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.register("sw.js");
    registration.addEventListener("updatefound", () => {
      const installing = registration.installing;
      installing?.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          // Never reload mid-typing or mid-review; the owner chooses.
          updateBanner.hidden = false;
        }
      });
    });
  } catch {
    // A missing service worker only costs offline shell support.
  }
  element<HTMLButtonElement>("update-reload").addEventListener("click", () => {
    void navigator.serviceWorker.getRegistration().then((registration) => registration?.update()).finally(() => location.reload());
  });
}

void boot();
