import type {
  ChatPresetId, ChatProfile, CliProviderId, Connector, ConnectorTestResult, ModelCatalog, ModelSelection, ProviderId,
} from "../shared/contracts.js";
import { chatPresets } from "../shared/chat-presets.js";
import { configuredConnectors } from "../shared/connectors.js";
import { isCliProvider } from "../shared/editing.js";
import { freeAgentNames } from "../shared/free-agents.js";
import { applyPreferredProvider, composer, focusPrompt, offerProvider, savesCodexChatModel, setCodexChatModel } from "./composer.js";
import { messageOf } from "./dom.js";
import { providerNames } from "./labels.js";
import { chatProviderId } from "./providers.js";
import { api, app, appSignal } from "./state.js";
import { focusElement, selectChat, showError, showView, switchMode, workspace } from "./workspace.js";

app.connectors = (["codex", "opencode", "claude", "antigravity", "github-copilot", "freecode",
  ...Object.keys(freeAgentNames) as CliProviderId[]] as const).map((id) => ({ id, name: providerNames[id], status: "checking" }));

export const catalogs: Partial<Record<ProviderId, ModelCatalog>> = {};
const modelRequests: Partial<Record<ProviderId, Promise<void>>> = {};

const emptyForm = { name: "", url: "", key: "", manual: "", clear: false };

export const connection = {
  selectedId: "codex" as ProviderId,
  catalogOpen: false,
  search: "",
  checking: false,
  /** One connector action at a time: a save, download, test or removal. */
  busy: false,
  action: undefined as { providerId: ProviderId; message: string } | undefined,
  pendingModel: undefined as ModelSelection | undefined,
  /** Set while a chat connection's settings are open. */
  preset: undefined as ChatPresetId | undefined,
  profiles: [] as ChatProfile[],
  profileMessage: "",
  form: emptyForm,
};
let profileRevision = 0;

export const tests = {
  busy: false,
  results: [] as ConnectorTestResult[],
  message: "",
  failed: false,
};

export function isLoadingModels(providerId: ProviderId) {
  return Boolean(modelRequests[providerId]);
}

export function selectedProfile() {
  return connection.profiles.find((entry) => entry.id === connection.selectedId);
}

export interface ModelOption { value: string; label: string; disabled?: boolean }
export interface ModelPicker {
  fallback: string;
  fallbackDisabled: boolean;
  free: ModelOption[];
  local: ModelOption[];
  localLabel: string;
  online: ModelOption[];
  value: string;
  disabled: boolean;
}

function shortModelName(model: ModelCatalog["models"][number]) {
  return (model.name === model.id ? model.id.split("/").pop() ?? model.id : model.name).replace(/\s+\([^)]*\)$/, "");
}

/** The choices of a model select. The composer uses short names and may track its own selection. */
export function modelPicker(providerId: ProviderId, { short = false, selected }: { short?: boolean; selected?: string } = {}): ModelPicker {
  const catalog = catalogs[providerId];
  const loading = isLoadingModels(providerId);
  const providerName = isCliProvider(providerId) ? providerNames[providerId]
    : app.connectors.find((connector) => connector.id === providerId)?.name ?? "Connector";
  const kiloFree = providerId === "kilo" && catalog?.freeOnly !== false;
  const mustChoose = providerId.startsWith("chat:") || kiloFree;
  const free: ModelOption[] = [];
  const local: ModelOption[] = [];
  const online: ModelOption[] = [];
  for (const model of catalog?.models ?? []) {
    const label = short ? shortModelName(model) : model.name === model.id ? model.id : `${model.name} (${model.id})`;
    const isFree = providerId === "kilo" && model.price?.input === 0 && model.price.output === 0;
    (isFree ? free : model.available ? local : online).push({
      value: model.id, label: isFree ? `${label} (free)` : label, disabled: !model.available,
    });
  }
  const pending = connection.pendingModel?.providerId === providerId ? connection.pendingModel.model : undefined;
  const current = selected ?? pending ?? catalog?.selected ?? "";
  if (current && !kiloFree && !catalog?.models.some((model) => model.id === current && model.available)) {
    local.push({ value: current, label: short ? current.split("/").pop() ?? current : `${current} (saved selection)` });
  }
  return {
    fallback: loading && !catalog ? "Loading models…" : mustChoose ? "Choose a model" : `${providerName} default`,
    fallbackDisabled: mustChoose,
    free, local, online,
    localLabel: providerId === "kilo" ? "Other models · price not verified here" : `Listed by ${providerName}`,
    value: [...free, ...local, ...online].some((option) => option.value === current) ? current : "",
    disabled: loading || connection.busy || !catalog,
  };
}

export function refreshModels(providerId: ProviderId) {
  const current = modelRequests[providerId];
  if (current) return current;
  const request = api.listModels(providerId).then((catalog) => {
    catalogs[providerId] = catalog;
  }).catch((error) => {
    catalogs[providerId] = { models: [], selected: "", localError: messageOf(error, "Could not load models. Try refreshing.") };
  }).finally(() => {
    delete modelRequests[providerId];
    appSignal.changed();
  });
  modelRequests[providerId] = request;
  appSignal.changed();
  return request;
}

export async function refreshConnectors() {
  if (connection.checking) return;
  connection.checking = true;
  const revision = profileRevision;
  appSignal.changed();
  try {
    const [inspected, saved] = await Promise.all([api.inspectProviders(), api.chatProfiles()]);
    if (revision === profileRevision) connection.profiles = saved;
    app.connectors = [...inspected.filter((entry) => !entry.id.startsWith("chat:")),
      ...connection.profiles.map(({ id, name }): Connector => ({ id, name, status: "detected", chatOnly: true }))];
  } catch {
    app.connectors = app.connectors.map((connector) => connector.id.startsWith("chat:") ? connector : ({
      ...connector, status: "unavailable", detail: "The installation check could not run.",
    }));
  } finally {
    connection.checking = false;
    if (!connection.catalogOpen && !connection.preset && app.connectors.find((entry) => entry.id === connection.selectedId)?.hidden) {
      const next = configuredConnectors(app.connectors).find((entry) => !entry.chatOnly);
      if (next) {
        connection.selectedId = next.id;
        connection.profileMessage = "";
      } else {
        openCatalog(false);
      }
    }
    applyPreferredProvider();
    appSignal.changed();
  }
}

export function openCatalog(focusSearch = true) {
  connection.catalogOpen = true;
  connection.preset = undefined;
  appSignal.changed();
  if (focusSearch) focusElement("connector-search");
}

export function searchCatalog(query: string) {
  connection.search = query;
  appSignal.changed();
}

export function selectConnector(id: ProviderId) {
  if (id !== connection.selectedId && connection.action) connection.action.message = "";
  const profile = connection.profiles.find((entry) => entry.id === id);
  if (profile) {
    openChatConnection(profile.preset, profile);
    focusElement("chat-connector-title");
    return;
  }
  connection.preset = undefined;
  connection.profileMessage = "";
  connection.selectedId = id;
  connection.catalogOpen = false;
  appSignal.changed();
  if (!catalogs[id] && !connection.busy) void refreshModels(id);
}

/** Opens a connector's page from the catalog, where the page heading becomes the reading position. */
export function viewConnector(id: ProviderId) {
  selectConnector(id);
  focusElement("connector-title");
}

export function configurePreset(id: ChatPresetId) {
  openChatConnection(id);
  focusElement("chat-connector-title");
}

function openChatConnection(preset: ChatPresetId, profile?: ChatProfile) {
  const defaults = chatPresets[preset];
  connection.preset = preset;
  connection.profileMessage = "";
  connection.selectedId = profile?.id ?? "codex";
  connection.catalogOpen = false;
  connection.form = {
    ...emptyForm, name: profile?.name ?? defaults.name, url: profile?.baseUrl ?? defaults.baseUrl, manual: profile?.manualModel ?? "",
  };
  appSignal.changed();
  if (profile && !catalogs[profile.id]) void refreshModels(profile.id);
}

export function editConnection(change: Partial<typeof emptyForm>) {
  connection.form = { ...connection.form, ...change };
  appSignal.changed();
}

export async function connectorAction(
  providerId: ProviderId, action: () => Promise<void>, pending: string, success: string, onError?: (error: unknown) => void,
) {
  if (connection.busy) return;
  connection.busy = true;
  const status = connection.action = { providerId, message: pending };
  appSignal.changed();
  try {
    await action();
    status.message = success;
  } catch (error) {
    status.message = messageOf(error, "Honeycomb could not complete this action.");
    onError?.(error);
  } finally {
    connection.busy = false;
    appSignal.changed();
  }
}

async function profileAction(action: () => Promise<void>, pending: string, success: string, fromChat = false) {
  if (connection.busy) return;
  connection.busy = true;
  connection.profileMessage = pending;
  appSignal.changed();
  try {
    await action();
    connection.profileMessage = success;
  } catch (error) {
    connection.profileMessage = messageOf(error, "Honeycomb could not complete this action.");
    if (fromChat) showError(error);
  } finally {
    connection.busy = false;
    appSignal.changed();
  }
}

export async function saveModel(model: string, from: "chat" | "connector") {
  const fromChat = from === "chat";
  if (fromChat && savesCodexChatModel()) return setCodexChatModel(model);
  const providerId = fromChat ? chatProviderId() : connection.selectedId;
  const catalog = catalogs[providerId];
  if (!catalog || connection.busy || modelRequests[providerId]) return;
  if (fromChat) composer.error = "";
  connection.pendingModel = { providerId, model };
  appSignal.changed();
  try {
    if (providerId.startsWith("chat:")) {
      await profileAction(async () => {
        await api.setModel({ providerId, model });
        catalog.selected = model;
        const profile = connection.profiles.find((entry) => entry.id === providerId);
        if (profile) profile.model = model;
      }, "Saving model selection…", "Model selection saved.", fromChat);
      return;
    }
    await connectorAction(providerId, async () => {
      await api.setModel({ providerId, model });
      catalog.selected = model;
    }, "Saving model selection…", "Model selection saved.", fromChat ? showError : undefined);
  } finally {
    connection.pendingModel = undefined;
    appSignal.changed();
  }
}

export function saveChatConnection() {
  const { preset, form } = connection;
  if (!preset || connection.busy) return;
  const previous = selectedProfile();
  void profileAction(async () => {
    const profile = await api.saveChatProfile({
      id: previous?.id, preset, name: form.name, baseUrl: form.url, manualModel: form.manual,
      apiKey: form.clear ? "" : form.key.trim() || undefined,
    });
    profileRevision++;
    connection.profiles = [...connection.profiles.filter((entry) => entry.id !== profile.id), profile];
    app.connectors = [...app.connectors.filter((entry) => entry.id !== profile.id),
      { id: profile.id, name: profile.name, status: "detected", chatOnly: true }];
    await modelRequests[profile.id];
    delete catalogs[profile.id];
    if (!connection.catalogOpen && connection.preset === preset && connection.selectedId === (previous?.id ?? "codex")) {
      openChatConnection(preset, profile);
    }
    applyPreferredProvider();
  }, "Saving connection…", "");
}

export function removeChatConnection() {
  const profile = selectedProfile();
  if (!profile || !window.confirm(`Remove ${profile.name}? Chat history will still be available.`)) return;
  void profileAction(async () => {
    await api.removeChatProfile(profile.id);
    profileRevision++;
    connection.profiles = connection.profiles.filter((entry) => entry.id !== profile.id);
    app.connectors = app.connectors.filter((entry) => entry.id !== profile.id);
    await modelRequests[profile.id];
    delete catalogs[profile.id];
    selectConnector("codex");
    applyPreferredProvider();
  }, "Removing connection…", "");
}

export function refreshConnectionModels() {
  connection.profileMessage = "";
  void refreshModels(connection.selectedId);
}

export function testChatConnection() {
  const profile = selectedProfile();
  const model = profile && modelPicker(profile.id).value;
  if (profile && model) void profileAction(() => api.testChatProfile({ id: profile.id, model }), "Testing the selected model…", "The model returned a reply.");
}

export async function openConnectionInChat() {
  if (workspace.mode !== "chat") await switchMode("chat");
  if (workspace.mode !== "chat" || composer.starting) return;
  selectChat(undefined);
  offerProvider(connection.selectedId);
  composer.error = "";
  showView("chats");
  focusPrompt();
}

export function openSelectedInChat() {
  offerProvider(connection.selectedId);
  composer.error = "";
  showView("chats");
  focusPrompt();
}

/** Starts a new Code chat with a manual terminal handoff selected. */
export async function openHandoffInChat(id: "freebuff" | "freecode") {
  if (workspace.mode !== "code") await switchMode("code");
  if (workspace.mode !== "code" || composer.starting) return;
  selectChat(undefined);
  offerProvider(id);
  showView("chats");
  focusElement(workspace.newProjectPath ? "prompt" : "composer-project-picker");
}

export function restoreConnector(connector: Connector & { id: CliProviderId }) {
  void connectorAction(connector.id, async () => {
    await api.restoreConnector(connector.id);
    await refreshConnectors();
    viewConnector(connector.id);
  }, `Adding ${connector.name}…`, `${connector.name} added.`,
  (error) => window.alert(messageOf(error, "Honeycomb could not add this connector.")));
}

export function removeSelectedConnector() {
  const connector = app.connectors.find((entry) => entry.id === connection.selectedId);
  if (!connector || !isCliProvider(connector.id) || connection.busy || connection.checking || connector.hidden) return;
  const providerId = connector.id;
  if (!window.confirm(`Remove ${connector.name} from Honeycomb? Its CLI and sign-in stay on this computer. You can add it again from Add connector.`)) return;
  void connectorAction(providerId, async () => {
    await api.removeConnector(providerId);
    delete catalogs[providerId];
    await refreshConnectors();
    const next = configuredConnectors(app.connectors).find((entry) => !entry.chatOnly);
    if (next) selectConnector(next.id);
  }, "Removing connector…", "");
}

export function downloadOpenCode() {
  void connectorAction("opencode", async () => {
    await api.installOpenCode();
    await refreshConnectors();
    await modelRequests.opencode;
    await refreshModels("opencode");
  }, "Downloading and checking OpenCode…", "OpenCode downloaded. You can now test a model.");
}

export function testOpenCode() {
  void connectorAction("opencode", () => api.testOpenCode(), "Testing the selected model…", "OpenCode returned a model response.");
}

export function setKiloFreeOnly(value: boolean) {
  void connectorAction("kilo", async () => {
    await api.setKiloFreeOnly(value);
    delete catalogs.kilo;
    await refreshModels("kilo");
  }, "Updating Kilo model filter…", value ? "Showing verified free models." : "Showing all models; free models are listed first.");
}

/** Setup finished for a connector, so choose its model next. */
export function chooseConnector(id: string) {
  if (!isCliProvider(id)) return;
  delete catalogs[id];
  selectConnector(id);
  focusElement("connector-model");
}

export async function testAllConnectors() {
  if (tests.busy || connection.busy || connection.checking || composer.starting || workspace.switchingMode || workspace.choosing) return;
  tests.busy = true;
  connection.busy = true;
  tests.results = [];
  tests.message = "Testing all connected connectors. Each test opens in Chats so you can watch it.";
  tests.failed = false;
  showView("chats");
  try {
    if (workspace.mode !== "chat") await switchMode("chat");
    if (workspace.mode !== "chat") throw new Error("Switch to Chat and try again.");
    tests.results = await api.testConnectors();
    tests.message = "";
  } catch (error) {
    tests.message = messageOf(error, "Could not test the connectors.");
    tests.failed = true;
  } finally {
    tests.busy = false;
    connection.busy = false;
    appSignal.changed();
  }
}
