import type { AgentRunSettings } from "../shared/agent-runs.js";
import type { McpSetupStatus } from "../shared/mcp-setup.js";
import { messageOf } from "./dom.js";
import { createSignal, flushChanges } from "./signal.js";
import { api } from "./state.js";
import { refreshCapacity } from "./workspace.js";

export interface Notice { text: string; error?: boolean }

/** The Settings page: what each form shows, what is saved, and the last message of each section. */
export const settingsSignal = createSignal();
export const settings = {
  coAuthor: true,
  commit: { text: "" } as Notice,
  runLimit: "1",
  runLimitError: "",
  runs: { text: "" } as Notice,
  workerMode: "self" as AgentRunSettings["workerDefaultMode"],
  worker: { text: "" } as Notice,
  mcp: undefined as McpSetupStatus | undefined,
  mcpBusy: false,
  /** The client whose setup is running. */
  mcpClient: undefined as "codex" | "freebuff" | undefined,
  mcpNotice: { text: "" } as Notice,
  resetting: false,
  reset: { text: "" } as Notice,
};
let commitLoaded = false;
let commitBusy = false;
let agentRuns: AgentRunSettings | undefined;
let agentRunsBusy = false;
const changed = () => settingsSignal.changed();

export function editSettings(change: Partial<Pick<typeof settings, "coAuthor" | "runLimit" | "workerMode">>) {
  Object.assign(settings, change);
  changed();
}

/** Each section loads once; the MCP status is read again on every visit. */
export function loadSettings() {
  loadCommitSettings();
  loadAgentRunSettings();
  loadMcpSetup();
}

function loadCommitSettings() {
  if (commitLoaded || commitBusy) return;
  commitBusy = true;
  void api.commitSettings().then((saved) => {
    commitLoaded = true;
    settings.coAuthor = saved.coAuthor;
  }).catch((error) => { settings.commit = { ...settings.commit, text: messageOf(error, "Could not load commit settings.") }; })
    .finally(() => { commitBusy = false; changed(); });
}

export async function saveCommitSettings() {
  if (commitBusy) return;
  commitBusy = true;
  settings.commit = { text: "Saving…" };
  changed();
  try {
    settings.coAuthor = (await api.saveCommitSettings({ coAuthor: settings.coAuthor })).coAuthor;
    commitLoaded = true;
    settings.commit = { text: "Commit settings saved." };
  } catch (error) {
    settings.commit = { text: messageOf(error, "Could not save commit settings."), error: true };
  } finally {
    commitBusy = false;
    changed();
  }
}

function showAgentRuns(saved: AgentRunSettings) {
  agentRuns = saved;
  settings.runLimit = String(saved.maxConcurrentRuns);
  settings.workerMode = saved.workerDefaultMode;
  settings.runLimitError = "";
}

function loadAgentRunSettings() {
  if (agentRuns || agentRunsBusy) return;
  agentRunsBusy = true;
  void api.agentRunSettings().then(showAgentRuns)
    .catch((error) => { settings.runs = { ...settings.runs, text: messageOf(error, "Could not load agent run settings.") }; })
    .finally(() => { agentRunsBusy = false; changed(); });
}

export async function saveAgentRunSettings() {
  if (agentRunsBusy) return;
  const raw = settings.runLimit.trim();
  const limit = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(limit) || limit < 1) {
    settings.runLimitError = "Enter a whole number of 1 or more.";
    changed();
    flushChanges();
    document.getElementById("agent-run-limit")?.focus();
    return;
  }
  settings.runLimitError = "";
  agentRunsBusy = true;
  settings.runs = { text: "Saving…" };
  changed();
  try {
    const saved = await api.saveAgentRunSettings({ maxConcurrentRuns: limit, workerDefaultMode: agentRuns?.workerDefaultMode ?? "self" });
    showAgentRuns(saved);
    refreshCapacity();
    settings.runs = { text: saved.maxConcurrentRuns === 1
      ? "Agent run settings saved. Turns run one at a time."
      : `Agent run settings saved. Up to ${saved.maxConcurrentRuns} turns can run at once across chats and agents.` };
  } catch (error) {
    // A failed write leaves the effective limit unchanged; the field keeps the typed value for correction.
    settings.runs = { text: messageOf(error, "Could not save agent run settings."), error: true };
  } finally {
    agentRunsBusy = false;
    changed();
  }
}

export async function saveWorkerMode() {
  if (agentRunsBusy) return;
  const mode = settings.workerMode;
  agentRunsBusy = true;
  settings.worker = { text: "Saving…" };
  changed();
  try {
    const current = agentRuns ?? await api.agentRunSettings();
    showAgentRuns(await api.saveAgentRunSettings({ maxConcurrentRuns: current.maxConcurrentRuns, workerDefaultMode: mode }));
    settings.worker = { text: "MCP worker default saved." };
  } catch (error) {
    settings.worker = { text: messageOf(error, "Could not save the MCP worker default."), error: true };
  } finally {
    agentRunsBusy = false;
    changed();
  }
}

function loadMcpSetup() {
  if (settings.mcpBusy) return;
  settings.mcpBusy = true;
  void api.mcpSetupStatus().then((status) => { settings.mcp = status; })
    .catch((error) => { settings.mcpNotice = { ...settings.mcpNotice, text: messageOf(error, "Could not read MCP setup status.") }; })
    .finally(() => { settings.mcpBusy = false; changed(); });
}

const mcpClients = {
  codex: { name: "Codex", setup: () => api.setupCodexMcp() },
  freebuff: { name: "Freebuff", setup: () => api.setupFreebuffMcp() },
};

export async function setUpMcp(client: keyof typeof mcpClients) {
  if (settings.mcpBusy) return;
  const { name, setup } = mcpClients[client];
  settings.mcpBusy = true;
  settings.mcpClient = client;
  settings.mcpNotice = { text: "" };
  changed();
  try {
    settings.mcp = await setup();
    settings.mcpNotice = { text: `${name} is set up. Start a new ${name} session to use Honeycomb.` };
  } catch (error) {
    settings.mcpNotice = { text: messageOf(error, `Could not set up ${name}.`), error: true };
  } finally {
    settings.mcpBusy = false;
    settings.mcpClient = undefined;
    changed();
  }
}

async function copyMcp(copy: () => Promise<void>, success: string, failure: string) {
  try {
    await copy();
    settings.mcpNotice = { text: success };
  } catch (error) {
    settings.mcpNotice = { text: messageOf(error, failure), error: true };
  }
  changed();
}

export function copyCodexMcp() {
  void copyMcp(() => api.copyMcpSetupCommand(), "Codex setup command copied.", "Could not copy the Codex setup command.");
}

export function copyFreebuffMcp() {
  void copyMcp(() => api.copyFreebuffMcpConfig(),
    "Freebuff MCP config copied. Paste it into Freebuff Desktop's custom MCP form, or merge its honeycomb entry into an existing ~/.agents/mcp.json file.",
    "Could not copy the Freebuff MCP config.");
}

export async function factoryReset() {
  settings.resetting = true;
  settings.reset = { text: "" };
  changed();
  try {
    if (await api.factoryReset()) {
      // The app restarts, so the button stays off.
      settings.reset = { text: "Restarting Honeycomb…" };
      changed();
      return;
    }
  } catch (error) {
    settings.reset = { text: messageOf(error, "Could not reset Honeycomb."), error: true };
  }
  settings.resetting = false;
  changed();
}
