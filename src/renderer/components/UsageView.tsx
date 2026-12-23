import { useEffect, useState } from "react";
import type { SyntheticEvent } from "react";
import { errorText } from "../dom.js";
import { BudgetForm } from "../smart/Budgets.js";
import { UsageCards } from "../smart/UsageCards.js";
import { exportUsage, importUsage, refreshActivity, refreshQuota, setPeriod, setQuotaStatus, usage, usageSignal } from "../smart/usage.js";
import type { UsagePeriod } from "../smart/usage.js";
import { api, appSignal } from "../state.js";
import { workspace } from "../workspace.js";
import { Markdown } from "./Feed.js";

function ConnectorUsage() {
  usageSignal.use();
  return (
    <section className="connector-card smart-settings-card" aria-labelledby="usage-title">
      <h2 id="usage-title">Connector usage</h2>
      <div className="workflow-actions">
        <label>
          Activity{" "}
          <select id="usage-period" className="connector-input" value={usage.period}
              onChange={(event) => setPeriod(event.target.value as UsagePeriod)}>
            <option value="hour">Hourly · last 24 hours</option>
            <option value="day">Daily · last 7 days</option>
            <option value="week">Weekly · last 8 weeks</option>
          </select>
        </label>
        <button type="button" id="refresh-quotas" className="button" disabled={usage.busy} onClick={() => void refreshQuota(true)}>Refresh quota</button>
      </div>
      <p className="connector-note">
        Reported balances come from the provider. Estimated and manual readings are advisory: they never block a connector. Unknown anchors stay unknown.
      </p>
      <p id="quota-status" className="chat-status" role="status">{usage.status}</p>
      <div id="connector-usage"><UsageCards /></div>
      <div className="workflow-actions">
        <button type="button" id="export-usage-json" className="button" onClick={() => void exportUsage("json")}>Export usage history</button>
        <button type="button" id="export-usage-csv" className="button" onClick={() => void exportUsage("csv")}>Export CSV summary</button>
        <button type="button" id="import-usage" className="button" onClick={() => void importUsage()}>Import usage history</button>
      </div>
      <p id="usage-export-status" className="chat-status" role="status">{usage.exportStatus}</p>
    </section>
  );
}

const emptyReading = { connector: "", label: "", percent: "", reset: "" };

function ManualReading() {
  const [reading, setReading] = useState(emptyReading);
  const [status, setStatus] = useState("");
  const edit = (change: Partial<typeof emptyReading>) => setReading((current) => ({ ...current, ...change }));

  async function record(event: SyntheticEvent) {
    event.preventDefault();
    const connector = reading.connector.trim();
    const label = reading.label.trim();
    const { percent, reset } = reading;
    if (!connector || !label) return setStatus("Enter the connector and which allowance this is.");
    if (!percent && !reset) return setStatus("Enter a remaining percentage, a reset time, or both.");
    setStatus("Saving reading…");
    try {
      await api.recordManualUsage({
        connector, label,
        remainingPercent: percent ? Number(percent) : undefined,
        resetAt: reset ? new Date(reset).getTime() : undefined,
      });
      setStatus("Reading recorded.");
      setReading(emptyReading);
      await refreshQuota(false);
    } catch (error) {
      setStatus(errorText(error));
    }
  }

  return (
    <section className="connector-card smart-settings-card" aria-labelledby="manual-reading-title">
      <h2 id="manual-reading-title">Record a reading</h2>
      <p className="connector-note">
        For allowances Honeycomb cannot read, record the balance or reset time the provider showed you. Manual readings are advisory and expire.
      </p>
      <form id="manual-reading-form" onSubmit={(event) => void record(event)}>
        <div className="workflow-actions">
          <label>
            Connector{" "}
            <input id="manual-connector" className="connector-input" required maxLength={100} placeholder="claude"
              value={reading.connector} onChange={(event) => edit({ connector: event.target.value })} />
          </label>
          <label>
            Allowance{" "}
            <input id="manual-label" className="connector-input" required maxLength={120} placeholder="Weekly window"
              value={reading.label} onChange={(event) => edit({ label: event.target.value })} />
          </label>
          <label>
            Remaining %{" "}
            <input id="manual-percent" className="connector-input" type="number" min="0" max="100" step="0.1"
              value={reading.percent} onChange={(event) => edit({ percent: event.target.value })} />
          </label>
          <label>
            Next reset{" "}
            <input id="manual-reset" className="connector-input" type="datetime-local"
              value={reading.reset} onChange={(event) => edit({ reset: event.target.value })} />
          </label>
        </div>
        <button type="submit" className="button button-primary">Record reading</button>
        <p id="manual-reading-status" role="status">{status}</p>
      </form>
    </section>
  );
}

function showLinkError(error: unknown) {
  setQuotaStatus(errorText(error));
}

function UsagePlan() {
  const [plan, setPlan] = useState<{ text?: string; error?: string }>({});
  useEffect(() => { void api.usagePlan().then((text) => setPlan({ text }), (error) => setPlan({ error: errorText(error) })); }, []);
  return (
    <section className="connector-card smart-settings-card" aria-labelledby="usage-plan-title">
      <h2 id="usage-plan-title">Usage plan</h2>
      <p className="connector-note">The plan for live provider usage, bundled with this app. It is read from the installed copy, so it works offline.</p>
      {plan.error ? <div id="usage-plan" className="markdown">{plan.error}</div>
        : <Markdown id="usage-plan" file text={plan.text ?? ""} onError={showLinkError} />}
    </section>
  );
}

export function UsageView() {
  appSignal.use();
  const shown = workspace.view === "usage";
  useEffect(() => {
    if (!shown) return;
    const timer = window.setInterval(() => void refreshActivity(), 60_000);
    return () => window.clearInterval(timer);
  }, [shown]);
  return (
    <main id="usage" className="library" aria-labelledby="usage-page-title" hidden={!shown}>
      <div className="library-header">
        <h1 id="usage-page-title">Usage tracker</h1>
      </div>
      <ConnectorUsage />
      <ManualReading />
      <section className="connector-card smart-settings-card" aria-labelledby="usage-budget-title">
        <h2 id="usage-budget-title">Local usage budgets</h2>
        <p className="connector-note">
          Budgets are shared across a provider's models. OpenCode can use separate provider accounts such as opencode, opencode-go or ollama. Enter the known allowance and next reset when available; unknown reset times stay unknown. Existing model-specific budgets are labeled as exceptions and can be converted to a shared provider budget. Copilot request counts are a soft daily pacing estimate, not Microsoft's monthly premium-request meter. Freebuff uses timed task hours. Activity outside Honeycomb is not counted.
        </p>
        <p className="connector-note">
          Token and cost estimates require the connector to report those values; missing reports are not proof of unused allowance. A request budget counts Honeycomb runs, which can each contain multiple model requests.
        </p>
        <BudgetForm />
      </section>
      <UsagePlan />
    </main>
  );
}
