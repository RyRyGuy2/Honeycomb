import type { SyntheticEvent } from "react";
import {
  copyCodexMcp, copyFreebuffMcp, editSettings, factoryReset, saveAgentRunSettings, saveCommitSettings, saveWorkerMode, setUpMcp, settings, settingsSignal,
} from "../settings.js";
import type { Notice } from "../settings.js";
import { SmartSettingsForm } from "../smart/SmartSettings.js";
import { appSignal } from "../state.js";
import { AccountSection } from "./SignIn.js";
import { DataSection, HelpSection, UpdatesSection } from "./AboutSections.js";
import { workspace } from "../workspace.js";

/** A section's last message, marked when it is a failure. */
function Status({ id, notice }: { id: string; notice: Notice }) {
  return <p id={id} className="chat-status" role="status" data-error={notice.error}>{notice.text}</p>;
}

function onSubmit(save: () => Promise<void>) {
  return (event: SyntheticEvent) => {
    event.preventDefault();
    void save();
  };
}

function clientStatus(name: string, client: { found: boolean; configured: boolean; detail?: string } | undefined, missing: string) {
  if (!client) return `${name}: checking…`;
  if (client.configured) return `${name}: set up. Start a new ${name} session to use Honeycomb.`;
  return `${name}: ${client.found ? "found" : missing}, not set up yet.${client.detail ? ` ${client.detail}` : ""}`;
}

function CommitSection() {
  return (
    <section className="connector-card smart-settings-card" aria-labelledby="commit-settings-title">
      <h2 id="commit-settings-title">Commit attribution</h2>
      <form id="commit-settings-form" onSubmit={onSubmit(saveCommitSettings)}>
        <label className="commit-attribution-option">
          <input type="checkbox" id="commit-credit-honeycomb" checked={settings.coAuthor}
              onChange={(event) => editSettings({ coAuthor: event.target.checked })} />
          {" "}Credit Honeycomb as a co-author
        </label>
        <p className="connector-note">
          Applying reviewed changes commits with your configured Git name and email (
          <code>git config user.name</code>
          {" "}and{" "}
          <code>user.email</code>
          ). Honeycomb adds a{" "}
          <code>Co-Authored-By</code>
          {" "}trailer unless you turn this off.
        </p>
        <button type="submit" className="button button-primary">Save commit settings</button>
        <Status id="commit-settings-status" notice={settings.commit} />
      </form>
    </section>
  );
}

function AgentRunsSection() {
  return (
    <section className="connector-card smart-settings-card" aria-labelledby="agent-runs-title">
      <h2 id="agent-runs-title">Agent runs</h2>
      <form id="agent-run-settings-form" noValidate onSubmit={onSubmit(saveAgentRunSettings)}>
        <label className="model-field" htmlFor="agent-run-limit">
          Concurrent turns across chats and agents{" "}
          <input
            id="agent-run-limit"
            className="connector-input"
            type="number"
            min="1"
            step="1"
            value={settings.runLimit}
            onChange={(event) => editSettings({ runLimit: event.target.value })}
            aria-invalid={Boolean(settings.runLimitError)}
            inputMode="numeric"
            required
            aria-describedby="agent-run-limit-help agent-run-limit-error" />
        </label>
        <p id="agent-run-limit-help" className="connector-note">
          Maximum turns running at once across Honeycomb, shared by chats, graph agents and workflow steps. Each graph can set a lower maximum. Every editing run uses its own Git worktree. Higher limits may use more resources and provider allowance.
        </p>
        <p id="agent-run-limit-error" className="connector-note" role="alert" hidden={!settings.runLimitError}>{settings.runLimitError}</p>
        <button type="submit" className="button button-primary">Save agent run settings</button>
        <Status id="agent-run-settings-status" notice={settings.runs} />
      </form>
    </section>
  );
}

function McpSection() {
  const { mcp, mcpBusy, mcpClient } = settings;
  return (
    <section className="connector-card" aria-labelledby="mcp-setup-title">
      <h2 id="mcp-setup-title">MCP server</h2>
      <p className="connector-note">
        Honeycomb starts the background runtime when the app opens. Codex and other MCP clients start the small MCP adapter, which connects to that runtime.
      </p>
      <p className="connector-note" id="mcp-runtime-status">{!mcp ? "Runtime: checking…" : mcp.runtimeRunning ? `Runtime: running. Data folder: ${mcp.dataDir}`
          : "Runtime: not reachable yet. Honeycomb starts it when the app opens."}</p>
      <p className="connector-note" id="mcp-codex-status">{mcp && !mcp.codex.found ? "Codex: not found. Install the Codex CLI first." : clientStatus("Codex", mcp?.codex, "not found")}</p>
      <p className="connector-note" id="mcp-freebuff-status">{clientStatus("Freebuff", mcp?.freebuff, "CLI not found on PATH")}</p>
      <p className="connector-note">
        Set up Codex or Freebuff to write the MCP entry for you. The entry launches Honeycomb's own executable, so it needs no global Node and no token. Freebuff stays a manual handoff and uses Honeycomb as an MCP client.
      </p>
      <div className="workflow-actions">
        <button type="button" id="mcp-setup-codex" className="button button-primary" disabled={mcpBusy || !mcp?.codex.found} onClick={() => void setUpMcp("codex")}>
          {mcpClient === "codex" ? "Setting up…" : "Set up Codex"}
        </button>
        <button type="button" id="mcp-copy-setup" className="button" onClick={copyCodexMcp}>Copy Codex command</button>
        <button type="button" id="mcp-setup-freebuff" className="button" disabled={mcpBusy} onClick={() => void setUpMcp("freebuff")}>
          {mcpClient === "freebuff" ? "Setting up…" : "Set up Freebuff"}
        </button>
        <button type="button" id="mcp-copy-freebuff" className="button" onClick={copyFreebuffMcp}>Copy Freebuff config</button>
      </div>
      <Status id="mcp-setup-status" notice={settings.mcpNotice} />
      <form id="mcp-worker-settings-form" onSubmit={onSubmit(saveWorkerMode)}>
        <label className="model-field" htmlFor="mcp-worker-default-mode">
          Default when a worker pulls work{" "}
          <select id="mcp-worker-default-mode" className="connector-input" aria-describedby="mcp-worker-default-mode-help"
            value={settings.workerMode} onChange={(event) => editSettings({ workerMode: event.target.value === "delegate" ? "delegate" : "self" })}>
            <option value="self">Do the work in the calling session</option>
            <option value="delegate">Delegate to the assignment's planned route</option>
          </select>
        </label>
        <p id="mcp-worker-default-mode-help" className="connector-note">
          App default for{" "}
          <code>work_as_worker</code>
          {" "}when the call and the worker set no mode. A worker can save its own default, and each call can choose a mode.
        </p>
        <button type="submit" className="button button-primary">Save MCP worker default</button>
        <Status id="mcp-worker-settings-status" notice={settings.worker} />
      </form>
    </section>
  );
}

function FactoryReset() {
  return (
    <section className="connector-card" aria-labelledby="factory-reset-title">
      <h2 id="factory-reset-title">Factory reset</h2>
      <p className="connector-note" id="factory-reset-description">
        Clear Honeycomb’s local history, saved workflows, project list, and connectors. Project files and Git worktrees stay on disk.
      </p>
      <button type="button" id="factory-reset" className="button button-danger" aria-describedby="factory-reset-description"
        disabled={settings.resetting} onClick={() => void factoryReset()}>Factory reset</button>
      <Status id="factory-reset-status" notice={settings.reset} />
    </section>
  );
}

export function SettingsView() {
  appSignal.use();
  settingsSignal.use();
  return (
    <main id="settings" className="library" aria-labelledby="settings-title" hidden={workspace.view !== "settings"}>
      <div className="library-header">
        <h1 id="settings-title">Settings</h1>
      </div>
      <AccountSection />
      <section className="connector-card smart-settings-card" aria-labelledby="smart-settings-title">
        <h2 id="smart-settings-title">Smart routing</h2>
        <SmartSettingsForm />
      </section>
      <CommitSection />
      <AgentRunsSection />
      <McpSection />
      <DataSection />
      <UpdatesSection />
      <HelpSection />
      <FactoryReset />
    </main>
  );
}
