import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { SmartBilling, SmartConnector, SmartSettings as Settings, SmartStrength } from "../../shared/contracts.js";
import type { RouteBilling } from "../../shared/model-routes.js";
import type { RoutingPolicy } from "../../shared/routing-policy.js";
import { ModelField } from "../fields.js";
import { api, app, appSignal } from "../state.js";
import { billingLabels, connectorNames, tagLabels } from "./labels.js";
import { ensurePolicy, saveSettings, setSmartStatus, settingsSignal, smartState } from "./settings.js";

const AGENT_MODES = ["Agents off", "Propose and ask", "Automatic agents"] as const;
const ROUTE_BILLING: readonly RouteBilling[] = ["free", "included", "metered", "unknown"];
const FALLBACKS: ReadonlyArray<readonly [RoutingPolicy["fallback"], string]> = [
  ["same-model", "Same model only"], ["cross-model", "Any saved route"], ["smart", "Honeycomb ranking"],
];
const FREEBUFF_POLICIES: ReadonlyArray<readonly [Settings["freebuff"], string]> = [
  ["fallback", "Fallback"], ["prefer", "Prefer when suitable"], ["explicit", "Only when requested"], ["off", "Off"],
];

interface ModelChoice { id: string; name: string }

async function availableModels(connector: SmartConnector): Promise<ModelChoice[]> {
  if (connector === "freebuff") return [];
  const catalog = await api.listModels(connector as Exclude<SmartConnector, "freebuff">).catch(() => undefined);
  return catalog?.models.filter((model) => model.available).map(({ id, name }) => ({ id, name })) ?? [];
}

function ConnectorOptions({ order }: { order: readonly SmartConnector[] }) {
  return order.map((id) => <option key={id} value={id}>{connectorNames[id]}</option>);
}

/** One row of an ordered list, with buttons that move it. */
function OrderedRow({ name, index, count, onMove, children, after }: {
  name: string; index: number; count: number; onMove: (index: number) => void; children: ReactNode; after?: ReactNode;
}) {
  return (
    <li>
      {children}
      <button type="button" className="button" aria-label={`Move ${name} up`} disabled={index === 0} onClick={() => onMove(index - 1)}>↑</button>
      <button type="button" className="button" aria-label={`Move ${name} down`} disabled={index === count - 1} onClick={() => onMove(index + 1)}>↓</button>
      {after}
    </li>
  );
}

function AddPreference({ settings, order }: { settings: Settings; order: readonly SmartConnector[] }) {
  const [chosen, setChosen] = useState<SmartConnector>();
  const connector = chosen && order.includes(chosen) ? chosen : order[0]!;
  const [model, setModel] = useState("");
  const [strengths, setStrengths] = useState<SmartStrength[]>([]);
  const [billing, setBilling] = useState<SmartBilling | "">("");
  const [suggestions, setSuggestions] = useState<{ connector: SmartConnector; models: ModelChoice[] }>();
  const wanted = useRef<SmartConnector>(undefined);

  async function suggest(id: SmartConnector) {
    if (wanted.current === id) return;
    wanted.current = id;
    const models = await availableModels(id);
    if (wanted.current === id) setSuggestions({ connector: id, models });
  }

  function add() {
    const key = model.trim();
    if (!key || (!strengths.length && !billing)) {
      setSmartStatus("Enter a model and choose a strength or billing preference.");
      return;
    }
    settings.strengths = [...settings.strengths.filter((entry) => entry.connector !== connector || entry.model !== key),
      { connector, model: key, strengths, ...(billing && { billing }) }];
    setModel("");
    setStrengths([]);
    setBilling("");
    setSmartStatus("Model preferences updated. Save Smart settings to apply them.");
  }

  return (
    <>
      <ModelField label="Connector">
        <select className="connector-input" value={connector} onChange={(event) => {
          const id = event.target.value as SmartConnector;
          setChosen(id);
          void suggest(id);
        }}><ConnectorOptions order={order} /></select>
      </ModelField>
      <ModelField label="Model ID or Freebuff model name">
        <input className="connector-input" list="smart-model-options" maxLength={200} value={model}
          onFocus={() => void suggest(connector)} onChange={(event) => setModel(event.target.value)} />
      </ModelField>
      <datalist id="smart-model-options">
        {suggestions?.connector === connector && suggestions.models.map((entry) => <option key={entry.id} value={entry.id} />)}
      </datalist>
      <div className="workflow-actions">
        {(Object.keys(tagLabels) as SmartStrength[]).map((strength) => (
          <label key={strength}>
            <input type="checkbox" checked={strengths.includes(strength)} onChange={(event) => setStrengths(
              (Object.keys(tagLabels) as SmartStrength[]).filter((entry) => entry === strength ? event.target.checked : strengths.includes(entry)))} />
            {` ${tagLabels[strength]}`}
          </label>
        ))}
      </div>
      <ModelField label="Billing">
        <select className="connector-input" value={billing} onChange={(event) => setBilling(event.target.value as SmartBilling | "")}>
          <option value="">Automatic</option>
          {Object.entries(billingLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </ModelField>
      <button type="button" className="button" onClick={add}>Add model preference</button>
    </>
  );
}

function SettingsFields({ settings, order }: { settings: Settings; order: readonly SmartConnector[] }) {
  const { changed } = settingsSignal;
  const control = settings.agentControl ?? 1;

  function move(id: SmartConnector, destination: number) {
    const next = order.filter((entry) => entry !== id);
    next.splice(Math.max(0, Math.min(next.length, destination)), 0, id);
    let cursor = 0;
    // Hidden connectors keep their place.
    settings.order = settings.order.map((entry) => order.includes(entry) ? next[cursor++] ?? entry : entry);
    changed();
  }

  return (
    <>
      <label>
        <input type="checkbox" checked={control === 2} onChange={(event) => { settings.agentControl = event.target.checked ? 2 : 1; changed(); }} />
        {" "}Auto select best option
      </label>
      <ModelField label="Agent control">
        <input type="range" min={0} max={2} step={1} value={control} aria-valuetext={AGENT_MODES[control]}
          onChange={(event) => { settings.agentControl = Number(event.target.value) as 0 | 1 | 2; changed(); }} />
      </ModelField>
      <p className="connector-note">{AGENT_MODES[control]}</p>
      <ModelField label="Smart worker time limit">
        <select className="connector-input" value={settings.workerTimeoutMs ?? 15 * 60_000}
          onChange={(event) => { settings.workerTimeoutMs = Number(event.target.value); changed(); }}>
          {[5, 10, 15, 20, 30].map((minutes) => <option key={minutes} value={minutes * 60_000}>{`${minutes} minutes`}</option>)}
        </select>
      </ModelField>
      <p className="connector-note">
        Smart proposes capable free or local agents to save paid usage. By default, each launch waits for your approval. Save to apply this setting to new Smart runs.
      </p>
      <h3>Connector order</h3>
      <ol className="smart-connector-order">
        {order.map((id, index) => (
          <OrderedRow key={id} name={connectorNames[id]} index={index} count={order.length} onMove={(destination) => move(id, destination)}>
            <label>
              <input type="checkbox" checked={!settings.disabled.includes(id)} onChange={(event) => {
                settings.disabled = event.target.checked ? settings.disabled.filter((entry) => entry !== id) : [...settings.disabled, id];
                changed();
              }} />
              {` ${connectorNames[id]}`}
            </label>
          </OrderedRow>
        ))}
      </ol>
      <ModelField label="Freebuff preference">
        <select className="connector-input" value={settings.freebuff}
          onChange={(event) => { settings.freebuff = event.target.value as Settings["freebuff"]; changed(); }}>
          {FREEBUFF_POLICIES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </ModelField>
      <label>
        <input type="checkbox" checked={settings.allowOverage} onChange={(event) => { settings.allowOverage = event.target.checked; changed(); }} />
        {" "}Allow paid overage when included quota is exhausted
      </label>
      <h3>Model preferences</h3>
      <div>
        {settings.strengths.map((entry, index) => (
          <div key={`${entry.connector}/${entry.model}`} className="smart-strength-entry">
            <span>
              {[connectorNames[entry.connector], entry.model,
                [...entry.strengths.map((tag) => tagLabels[tag]), ...(entry.billing ? [billingLabels[entry.billing]] : [])].join(", ")].filter(Boolean).join(" · ")}
            </span>
            <button type="button" className="button" onClick={() => { settings.strengths.splice(index, 1); changed(); }}>Remove</button>
          </div>
        ))}
      </div>
      <p className="connector-note">Add a model ID from the connector’s catalog. For Freebuff, use the model name you see in /model.</p>
      <AddPreference settings={settings} order={order} />
    </>
  );
}

/** Route order: the saved policy decides the worker and the coordinator chains. */
function RouteControls({ settings, order }: { settings: Settings; order: readonly SmartConnector[] }) {
  const { changed } = settingsSignal;
  const saved = settings.routingPolicy;
  const routes = saved?.workerRoutes ?? [];
  const allowed = saved?.allowedBilling ?? ["free", "included"];
  const [chosen, setChosen] = useState<SmartConnector>();
  const connector = chosen && order.includes(chosen) ? chosen : order[0]!;
  const [loaded, setLoaded] = useState<{ connector: SmartConnector; models: ModelChoice[] }>();
  const [routeModel, setRouteModel] = useState("");
  const [freebuffModel, setFreebuffModel] = useState("");
  const models = loaded?.connector === connector ? loaded.models : [];
  const selectedModel = models.some((entry) => entry.id === routeModel) ? routeModel : models[0]?.id ?? "";

  useEffect(() => {
    let current = true;
    void availableModels(connector).then((found) => { if (current) setLoaded({ connector, models: found }); });
    return () => { current = false; };
  }, [connector]);

  function change(edit: (list: string[]) => void) {
    const policy = ensurePolicy(settings);
    edit(policy.workerRoutes);
    edit(policy.coordinatorRoutes);
    changed();
  }

  function remove(routeId: string) {
    change((list) => { if (list.includes(routeId)) list.splice(list.indexOf(routeId), 1); });
  }

  function move(routeId: string, destination: number) {
    change((list) => {
      if (!list.includes(routeId)) return;
      list.splice(list.indexOf(routeId), 1);
      list.splice(Math.max(0, Math.min(list.length, destination)), 0, routeId);
    });
  }

  function addRoute() {
    const model = (connector === "freebuff" ? freebuffModel : selectedModel).trim();
    if (!model) {
      setSmartStatus("Choose a model before you add a route.");
      return;
    }
    const routeId = `${connector}/${model}`;
    if (routes.includes(routeId)) {
      setSmartStatus(`${routeId} is already in the route order.`);
      return;
    }
    change((list) => list.push(routeId));
    setFreebuffModel("");
    setSmartStatus("Route added. Save Smart settings to apply the order.");
  }

  return (
    <>
      <p className="connector-note">
        {routes.length
          ? "Saved routes run in this order. A fallback moves to the next route when a provider fails. The same order is used for workers and the coordinator."
          : "No routes are saved, so Smart keeps its automatic ranking. Add a route to use a fixed order."}
      </p>
      <ModelField label="Fallback">
        <select className="connector-input" value={saved?.fallback ?? "same-model"}
          onChange={(event) => { ensurePolicy(settings).fallback = event.target.value as RoutingPolicy["fallback"]; changed(); }}>
          {FALLBACKS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </ModelField>
      <ModelField label="Allowed billing">
        <div className="workflow-actions">
          {ROUTE_BILLING.map((billing) => (
            <label key={billing}>
              <input type="checkbox" checked={allowed.includes(billing)} onChange={(event) => {
                ensurePolicy(settings).allowedBilling = ROUTE_BILLING.filter((entry) => entry === billing ? event.target.checked : allowed.includes(entry));
                changed();
              }} />
              {` ${billing}`}
            </label>
          ))}
        </div>
      </ModelField>
      <ol className="smart-connector-order">
        {routes.map((routeId, index) => (
          <OrderedRow key={routeId} name={routeId} index={index} count={routes.length} onMove={(destination) => move(routeId, destination)}
            after={<button type="button" className="button" onClick={() => remove(routeId)}>Remove</button>}>
            <span>{routeId}</span>
          </OrderedRow>
        ))}
      </ol>
      <ModelField label="Add route: connector">
        <select className="connector-input" value={connector} onChange={(event) => setChosen(event.target.value as SmartConnector)}>
          <ConnectorOptions order={order} />
        </select>
      </ModelField>
      <ModelField label="Add route: model">
        <select className="connector-input" hidden={connector === "freebuff"} value={selectedModel} onChange={(event) => setRouteModel(event.target.value)}>
          {models.map((entry) => <option key={entry.id} value={entry.id}>{entry.name || entry.id}</option>)}
        </select>
      </ModelField>
      <input className="connector-input" placeholder="Freebuff model name" maxLength={200} hidden={connector !== "freebuff"}
        value={freebuffModel} onChange={(event) => setFreebuffModel(event.target.value)} />
      <button type="button" className="button" onClick={addRoute}>Add route</button>
    </>
  );
}

export function SmartSettingsForm() {
  settingsSignal.use();
  appSignal.use();
  const { settings } = smartState;
  const hidden = new Set<string>(app.connectors.filter((connector) => connector.hidden).map((connector) => connector.id));
  const order = settings?.order.filter((id) => id === "freebuff" || !hidden.has(id)) ?? [];
  return (
    <form id="smart-settings-form" onSubmit={(event) => { event.preventDefault(); void saveSettings(); }}>
      <div id="smart-settings-fields">{settings && <SettingsFields settings={settings} order={order} />}</div>
      <fieldset id="smart-route-policy" className="smart-route-policy">
        <legend>Route order</legend>
        <div id="smart-route-controls">{settings && <RouteControls settings={settings} order={order} />}</div>
      </fieldset>
      <button type="submit" className="button button-primary">Save Smart settings</button>
      <p id="smart-settings-status" className="chat-status" role="status">{smartState.status}</p>
    </form>
  );
}
