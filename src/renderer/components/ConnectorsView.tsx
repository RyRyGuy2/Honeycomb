import { useState } from "react";
import type { CliProviderId, Connector, ConnectorTestResult } from "../../shared/contracts.js";
import { chatPresets, isChatPreset } from "../../shared/chat-presets.js";
import { configuredConnectors } from "../../shared/connectors.js";
import { isCliProvider } from "../../shared/editing.js";
import { freeAgentCatalog, isFreeAgentId } from "../../shared/free-agents.js";
import {
  catalogs, configurePreset, connection, downloadOpenCode, editConnection, isLoadingModels, modelPicker, openCatalog, openConnectionInChat,
  openHandoffInChat, openSelectedInChat, refreshConnectionModels, refreshConnectors, refreshModels, removeChatConnection, removeSelectedConnector,
  restoreConnector, saveChatConnection, saveModel, searchCatalog, selectConnector, selectedProfile, setKiloFreeOnly, testAllConnectors, testChatConnection,
  testOpenCode, tests, viewConnector,
} from "../connectors.js";
import { connectorDescriptions, connectorLabels, installCommands } from "../labels.js";
import { api, app, appSignal } from "../state.js";
import { showError, workspace } from "../workspace.js";
import { openConnectorSetup } from "./ConnectorSetupDialog.js";
import { StatusDot } from "./Feed.js";
import { ModelSelect } from "./ModelSelect.js";

function monogramClass(id: string) {
  return `connector-monogram${id === "opencode" || id === "claude" ? ` ${id}` : ""}`;
}

function ConnectorEntry({ connector, label }: { connector: Connector; label: string }) {
  const { id, name } = connector;
  return (
    <button type="button" className="sidebar-item" data-connector={id} aria-controls={connector.chatOnly ? "chat-connector-settings" : "connector-detail"}
      aria-current={!connection.catalogOpen && id === connection.selectedId || undefined} onClick={() => selectConnector(id)}>
      <span className={monogramClass(id)} aria-hidden="true">{name.charAt(0)}</span>
      <span className="connector-row">
        <span>{name}</span>
        <span className="connector-row-status"><StatusDot status={connector.status} />{label}</span>
      </span>
    </button>
  );
}

export function ConnectorsSidebar() {
  appSignal.use();
  const { checking, catalogOpen } = connection;
  const available = configuredConnectors(app.connectors);
  return (
    <aside id="connectors-sidebar" className="sidebar-panel" aria-labelledby="connectors-sidebar-title" hidden={workspace.view !== "connectors"}>
      <h2 id="connectors-sidebar-title" className="sidebar-title">Connectors</h2>
      <button type="button" id="add-connector" className="button sidebar-action sidebar-primary" aria-controls="connector-catalog"
        aria-current={catalogOpen || undefined} onClick={() => openCatalog()}>
        <span aria-hidden="true">+</span>
        {" "}Add connector
      </button>
      <button type="button" id="test-connectors" className="button sidebar-action" disabled={checking || connection.busy || tests.busy || !available.length}
        title="Send a short test prompt to every connected connector. Each test opens in Chats." onClick={() => void testAllConnectors()}>
        {tests.busy ? "Testing connectors…" : "Test all connectors"}
      </button>
      <div className="sidebar-list">
        <div id="cli-connector-list" className="sidebar-list">
          {available.filter((connector) => !connector.chatOnly)
            .map((connector) => <ConnectorEntry key={connector.id} connector={connector} label={connectorLabels[connector.status]} />)}
        </div>
        <div id="chat-connector-list" className="sidebar-list">
          {available.filter((connector) => connector.chatOnly)
            .map((connector) => <ConnectorEntry key={connector.id} connector={connector} label="Configured" />)}
        </div>
        <p id="connector-empty" className="connector-note" hidden={catalogOpen || available.length > 0}>
          No connectors configured. Use Add connector to set one up.
        </p>
      </div>
      <button type="button" id="refresh-connectors" className="button sidebar-action" disabled={checking} onClick={() => void refreshConnectors()}>
        {checking ? "Checking…" : "Refresh"}
      </button>
    </aside>
  );
}

const resultLabels = { passed: "Passed", failed: "Failed", skipped: "Skipped" } satisfies Record<ConnectorTestResult["status"], string>;

function TestResult({ result }: { result: ConnectorTestResult }) {
  const details = [
    result.mode ? `Mode: ${result.mode}` : "",
    result.durationMs !== undefined ? `${(result.durationMs / 1000).toFixed(1)}s` : "",
    result.reply ? `Reply: ${result.reply}` : "",
    result.message ?? "",
  ].filter(Boolean).join(" · ");
  return (
    <div className="connector-test-result" data-status={result.status}>
      <div className="connector-test-head">
        <strong>{result.name}</strong>
        <span className={`connector-test-badge ${result.status}`}>{resultLabels[result.status]}</span>
      </div>
      {details && <p className="connector-note">{details}</p>}
    </div>
  );
}

function TestResults() {
  const { results, message } = tests;
  const count = (status: ConnectorTestResult["status"]) => results.filter((result) => result.status === status).length;
  const shown = Boolean(results.length || message);
  return (
    <section id="connector-test-results" className="connector-card" aria-labelledby="connector-test-title" hidden={!shown}>
      <h2 id="connector-test-title">Connector test results</h2>
      <p id="connector-test-status" className="connector-note" role="status" data-error={shown ? tests.failed : undefined}>
        {shown && (message || `${results.length} tested: ${count("passed")} passed, ${count("failed")} failed, ${count("skipped")} skipped.`)}
      </p>
      <div id="connector-test-list">{results.map((result) => <TestResult key={result.id} result={result} />)}</div>
    </section>
  );
}

function InstallCommand({ id, name }: { id: CliProviderId | "freebuff"; name: string }) {
  const [copied, setCopied] = useState<boolean>();
  if (id === "antigravity" || (isFreeAgentId(id) && !freeAgentCatalog[id].installCommand)) {
    const url = isFreeAgentId(id) ? freeAgentCatalog[id].installUrl : "https://antigravity.google/docs/cli/getting-started/";
    return (
      <div className="connector-install-command">
        <button type="button" className="button button-small" onClick={() => void api.openReplyLink(url).catch(showError)}>Open installation guide</button>
      </div>
    );
  }
  const command = installCommands[id];
  return (
    <div className="connector-install-command">
      <code>{command}</code>
      <button type="button" className="button button-small" aria-label={`Copy ${name} install command`}
        onClick={() => void api.copyInstallCommand(command).then(() => setCopied(true), () => setCopied(false))}>
        {copied === undefined ? "Copy" : copied ? "Copied" : "Copy failed"}
      </button>
      <span className="visually-hidden" role="status">
        {copied === undefined ? "" : copied ? "Install command copied." : "Select the command text to copy it manually."}
      </span>
    </div>
  );
}

function QuickSetup({ id }: { id: CliProviderId | "freebuff" | "huawei" }) {
  return <button type="button" className="button button-small" onClick={() => void openConnectorSetup(id)}>Quick setup</button>;
}

function CliCard({ connector, id }: { connector: Connector; id: CliProviderId }) {
  const { name, hidden } = connector;
  return (
    <article className="connector-result">
      <div>
        <h2>{name}</h2>
        <p className="connector-note">{connectorDescriptions[id]}</p>
        <p className="connector-note">{hidden ? "Removed from Honeycomb" : connectorLabels[connector.status]}</p>
        <InstallCommand id={id} name={name} />
      </div>
      <div className="connector-actions">
        {hidden
          ? <button type="button" className="button button-small button-primary" disabled={connection.busy} onClick={() => restoreConnector({ ...connector, id })}>Add to Honeycomb</button>
          : <button type="button" className="button button-small" onClick={() => viewConnector(id)}>{`View ${name}`}</button>}
        <QuickSetup id={id} />
        {!hidden && id === "freecode" && (
          <button type="button" className="button button-small" onClick={() => void openHandoffInChat("freecode")}>Use Freecode</button>
        )}
        {!hidden && isFreeAgentId(id) && (
          <button type="button" className="button button-small"
            onClick={() => void api.openReplyLink(freeAgentCatalog[id].source).catch(showError)}>Free-tier details</button>
        )}
        {!hidden && connector.downloadAvailable && !(connector.managed && connector.status === "detected") && (
          <button type="button" className="button button-small button-primary" disabled={connection.busy}
            onClick={() => { selectConnector("opencode"); downloadOpenCode(); }}>Download OpenCode</button>
        )}
      </div>
    </article>
  );
}

const FREEBUFF_DESCRIPTION = "Opens the official CLI in a separate Git worktree on Windows.";

function CatalogResults() {
  const query = connection.search.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(query);
  const cards = [
    ...app.connectors.flatMap((connector) => {
      const { id, name } = connector;
      return isCliProvider(id) && matches(`${name} ${connectorDescriptions[id]}`) ? [<CliCard key={id} connector={connector} id={id} />] : [];
    }),
    ...(matches(`Freebuff ${FREEBUFF_DESCRIPTION}`) ? [(
      <article key="freebuff" className="connector-result">
        <div>
          <h2>Freebuff</h2>
          <p className="connector-note">{FREEBUFF_DESCRIPTION}</p>
          <InstallCommand id="freebuff" name="Freebuff" />
        </div>
        <div className="connector-actions">
          <button type="button" className="button button-small" onClick={() => void openHandoffInChat("freebuff")}>Use Freebuff</button>
          <QuickSetup id="freebuff" />
        </div>
      </article>
    )] : []),
    ...(matches("huawei codearts") ? [(
      <article key="huawei" className="connector-result">
        <div>
          <h2>Huawei CodeArts</h2>
          <p className="connector-note">Setup guide; automated connector and free CLI eligibility are not yet verified.</p>
        </div>
        <QuickSetup id="huawei" />
      </article>
    )] : []),
    ...Object.entries(chatPresets).flatMap(([id, { name, description }]) => isChatPreset(id) && matches(`${name} ${description}`) ? [(
      <article key={`preset-${id}`} className="connector-result">
        <div><h2>{name}</h2><p className="connector-note">{description}</p></div>
        <button type="button" className="button button-small" onClick={() => configurePreset(id)}>Configure</button>
      </article>
    )] : []),
  ];
  return cards.length ? cards : <p className="connector-note">No connectors match your search.</p>;
}

function Catalog() {
  const open = connection.catalogOpen;
  return (
    <section id="connector-catalog" aria-labelledby="connector-catalog-title" hidden={!open}>
      <div className="library-header">
        <h1 id="connector-catalog-title">Add connector</h1>
        <p>Connect a coding agent or a model API.</p>
      </div>
      <label className="visually-hidden" htmlFor="connector-search">Search connectors</label>
      <input id="connector-search" className="connector-input" type="search" placeholder="Search connectors" autoComplete="off"
        value={connection.search} onChange={(event) => searchCatalog(event.target.value)} />
      <div id="connector-results" className="connector-results" aria-live="polite">{open && <CatalogResults />}</div>
    </section>
  );
}

function ChatConnection() {
  const { preset, form, busy } = connection;
  const profile = selectedProfile();
  const loading = Boolean(profile && isLoadingModels(profile.id));
  const picker = profile && modelPicker(profile.id);
  const requiresKey = Boolean(preset && chatPresets[preset].requiresKey);
  return (
    <section id="chat-connector-settings" aria-labelledby="chat-connector-title" hidden={connection.catalogOpen || !preset}>
      <div className="library-header">
        <h1 id="chat-connector-title" tabIndex={-1}>{profile?.name ?? (preset && chatPresets[preset].name)}</h1>
        <p id="chat-connector-description">{preset && chatPresets[preset].description}</p>
      </div>
      <div className="connector-card">
        <form id="chat-connection-form" onSubmit={(event) => { event.preventDefault(); saveChatConnection(); }}>
          <div className="model-field">
            <label htmlFor="chat-connection-name">Connection name</label>
            <input id="chat-connection-name" className="connector-input" required maxLength={100}
              value={form.name} onChange={(event) => editConnection({ name: event.target.value })} />
          </div>
          <div className="model-field">
            <label htmlFor="chat-connection-url">API base URL</label>
            <input id="chat-connection-url" className="connector-input" type="url" required maxLength={2048} placeholder="https://example.com/v1"
              value={form.url} onChange={(event) => editConnection({ url: event.target.value })} />
          </div>
          <div className="model-field">
            <label htmlFor="chat-connection-key">API key</label>
            <input id="chat-connection-key" className="connector-input" type="password" autoComplete="off" maxLength={8192}
              required={requiresKey && !profile?.hasApiKey} placeholder={!preset ? undefined : profile?.hasApiKey ? "Saved key" : requiresKey ? "Required" : "Optional"}
              value={form.key} onChange={(event) => editConnection({ key: event.target.value })} />
            <label id="chat-connection-clear-label" hidden={requiresKey || !profile?.hasApiKey}>
              <input type="checkbox" id="chat-connection-clear" checked={form.clear} onChange={(event) => editConnection({ clear: event.target.checked })} />
              {" "}Clear saved API key
            </label>
          </div>
          <div className="model-field">
            <label htmlFor="chat-connection-manual">Manual model ID (optional)</label>
            <input id="chat-connection-manual" className="connector-input" maxLength={512} autoComplete="off"
              value={form.manual} onChange={(event) => editConnection({ manual: event.target.value })} />
          </div>
          <div className="connector-actions">
            <button type="submit" id="save-chat-connection" className="button button-primary" disabled={busy}>Save connection</button>
            <button type="button" id="remove-chat-connection" className="button" hidden={!profile} disabled={busy} onClick={removeChatConnection}>Remove connection</button>
          </div>
        </form>
        <div id="chat-connection-controls" hidden={!profile}>
          <div className="model-field">
            <label htmlFor="chat-connection-model">Model</label>
            <div className="connector-actions">
              {picker ? (
                <ModelSelect id="chat-connection-model" className="connector-input" aria-describedby="chat-connection-status" picker={picker}
                  onSelect={(model) => void saveModel(model, "connector")} />
              ) : <select id="chat-connection-model" className="connector-input" aria-describedby="chat-connection-status" />}
              <button type="button" id="refresh-chat-connection-models" className="button" disabled={busy || loading} onClick={refreshConnectionModels}>Refresh models</button>
              <button type="button" id="test-chat-connection" className="button" disabled={busy || loading || !picker?.value} onClick={testChatConnection}>Test model</button>
            </div>
          </div>
          <button type="button" id="use-chat-connection" className="button button-primary" disabled={busy} onClick={() => void openConnectionInChat()}>Use in Chat</button>
        </div>
        <p id="chat-connection-status" className="connector-note" role="status">
          {connection.profileMessage || (loading ? "Looking for models…" : profile && catalogs[profile.id]?.localError)}
        </p>
      </div>
    </section>
  );
}

function ConnectorPage() {
  const { selectedId, checking, busy, action } = connection;
  // The page keeps the last CLI connector's place while a chat connection is open.
  const id = isCliProvider(selectedId) ? selectedId : "codex";
  const connector = app.connectors.find((entry) => entry.id === id) ?? { id, name: "Codex", status: "checking" as const };
  const { name, status } = connector;
  const detected = status === "detected";
  const catalog = catalogs[id];
  const loading = isLoadingModels(id);
  const note = connector.detail || (status === "missing" ? "Install the CLI and make it available on PATH." : "");
  const modelStatus = loading ? "Looking for models…" : [
    catalog?.localError,
    catalog?.onlineError,
    id === "kilo" && catalog ? "Free labels use Kilo's current Gateway catalog. Pricing and availability may change." : "",
    catalog?.models.some((model) => !model.available) ? "Online-only models must be available in your OpenCode setup before selection." : "",
  ].filter(Boolean).join(" ");
  return (
    <div id="connector-settings" hidden={connection.catalogOpen || Boolean(connection.preset)}>
      <div className="library-header connector-heading">
        <span id="connector-mark" className={monogramClass(id)} aria-hidden="true">{name.charAt(0)}</span>
        <div>
          <h1 id="connector-title" tabIndex={-1}>{name}</h1>
          <p id="connector-description">{connectorDescriptions[id]}</p>
        </div>
      </div>
      <section id="connector-detail" className="connector-card" aria-labelledby="connector-title">
        <dl className="connector-facts">
          <div>
            <dt>Installation</dt>
            <dd id="connector-status" className="run-state" role="status"><StatusDot status={status} />{connectorLabels[status]}</dd>
          </div>
          <div id="connector-version-row" hidden={!connector.version}>
            <dt>CLI version</dt>
            <dd id="connector-version">{connector.version}</dd>
          </div>
        </dl>
        <p id="connector-detail-note" className="connector-note" hidden={!note}>{note}</p>
        <div id="connector-install"><InstallCommand key={id} id={id} name={name} /><QuickSetup id={id} /></div>
        <button type="button" id="use-connector" className="button button-primary" disabled={!detected} onClick={openSelectedInChat}>{`Use ${name}`}</button>
        <div className="connector-model-settings">
          <div className="model-field">
            <label htmlFor="connector-model">Model</label>
            <label id="kilo-free-filter" hidden={id !== "kilo"}>
              <input type="checkbox" id="kilo-free-only" checked={catalog?.freeOnly !== false} disabled={loading || busy || !catalog}
                onChange={(event) => setKiloFreeOnly(event.target.checked)} />
              {" "}Show free models only
            </label>
            <div className="connector-actions">
              <ModelSelect id="connector-model" className="connector-input" aria-describedby="model-status" picker={modelPicker(id)}
                onSelect={(model) => void saveModel(model, "connector")} />
              <button type="button" id="refresh-models" className="button" disabled={loading || busy} onClick={() => void refreshModels(id)}>Refresh models</button>
            </div>
            <p id="model-status" className="connector-note" role="status">{modelStatus}</p>
          </div>
        </div>
        <div id="opencode-actions" hidden={id !== "opencode"}>
          <button type="button" id="download-opencode" className="button" hidden={!connector.downloadAvailable || (connector.managed && detected)}
            disabled={busy} onClick={downloadOpenCode}>Download OpenCode</button>
          <button type="button" id="test-opencode" className="button" disabled={!detected || busy || isLoadingModels("opencode")} onClick={testOpenCode}>Test model</button>
          <p className="connector-note">The test sends a short prompt using your selected model.</p>
        </div>
        <div id="claude-actions" hidden={id !== "claude" || !detected}>
          <button type="button" id="sign-in-claude" className="button" onClick={() => void openConnectorSetup("claude", "login")}>
            {connector.signedIn ? "Sign in again" : "Sign in"}
          </button>
          <p className="connector-note">
            Opens Claude Code's own sign-in in a terminal here and in your browser. You can also type /login in a Claude chat.
          </p>
        </div>
        <div id="connector-remove" hidden={!detected || connector.hidden}>
          <button type="button" id="remove-connector" className="button" disabled={checking || busy || tests.busy} onClick={removeSelectedConnector}>Remove from Honeycomb</button>
          <p className="connector-note">
            Removing hides this connector in Honeycomb. Its CLI and sign-in stay on this computer. Add it again from Add connector.
          </p>
        </div>
      </section>
      <p id="connector-action-status" className="connector-note" role="status" hidden={action?.providerId !== id}>{action?.message}</p>
      <p className="connector-note">Sign in or set a default model in the CLI before running a task.</p>
    </div>
  );
}

export function ConnectorsView() {
  appSignal.use();
  return (
    <main id="connectors" className="library" hidden={workspace.view !== "connectors"}>
      <TestResults />
      <Catalog />
      <ChatConnection />
      <ConnectorPage />
    </main>
  );
}
