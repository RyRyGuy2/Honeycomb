import { useEffect, useRef, useState } from "react";
import type { SmartConnector, UsageBudget } from "../../shared/contracts.js";
import { DraftInput, ModelField } from "../fields.js";
import { connectorNames } from "./labels.js";
import { saveBudgets, settingsSignal, smartState } from "./settings.js";

function localTime(at: number) {
  const date = new Date(at);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function Choice<T extends string>({ label, values, value, onChange }: { label: string; values: readonly T[]; value: T; onChange: (value: T) => void }) {
  return (
    <ModelField label={label}>
      <select className="connector-input" value={value} onChange={(event) => onChange(event.target.value as T)}>
        {values.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
      </select>
    </ModelField>
  );
}

function BudgetRow({ budget, index, onRemove }: { budget: UsageBudget; index: number; onRemove: () => void }) {
  const limit = useRef<HTMLInputElement>(null);
  const change = (next: Partial<UsageBudget>) => {
    Object.assign(budget, next);
    settingsSignal.changed();
  };
  useEffect(() => {
    if (smartState.focusBudget !== index) return;
    smartState.focusBudget = undefined;
    document.getElementById("usage-budget-title")?.scrollIntoView({ behavior: "smooth", block: "start" });
    limit.current?.focus();
    limit.current?.select();
  });
  return (
    <fieldset className="smart-usage-card" data-budget-index={index}>
      <legend>{`${connectorNames[budget.connector]} · ${budget.provider || "Shared provider allowance"}${budget.model ? ` · model exception: ${budget.model}` : ""}`}</legend>
      {budget.connector === "opencode" && (
        <ModelField label="Provider account">
          <DraftInput className="connector-input" value={budget.provider ?? ""}
            placeholder="opencode, opencode-go, ollama, anthropic… (blank shares across this connector)"
            onText={(text) => change({ provider: text.trim() || undefined })} />
        </ModelField>
      )}
      {budget.model && (
        <button type="button" className="button" onClick={() => change({
          provider: budget.provider ?? (budget.connector === "opencode" ? budget.model.split("/")[0] : budget.connector), model: "",
        })}>Share this budget across the provider's models</button>
      )}
      <Choice label="Unit" values={["requests", "tokens", "credits", "usd", "hours"]} value={budget.unit}
        onChange={(unit) => change({ unit, ...(unit === "credits" && { tokensPerCredit: budget.tokensPerCredit ?? 1 }) })} />
      <ModelField label="Tokens per credit (required for credit estimates)">
        <DraftInput className="connector-input" type="number" min={0} step="any" value={String(budget.tokensPerCredit ?? 1)}
          onText={(text) => change({ tokensPerCredit: Number(text) })} />
      </ModelField>
      <ModelField label="Allowance">
        <DraftInput ref={limit} className="connector-input" type="number" min={0} step="any" data-usage-budget-limit="" value={String(budget.limit)}
          onText={(text) => change({ limit: Number(text) })} />
      </ModelField>
      <ModelField label="Already used at tracking start">
        <DraftInput className="connector-input" type="number" min={0} step="any" value={String(budget.used)} onText={(text) => change({ used: Number(text) })} />
      </ModelField>
      <Choice label="Reset" values={["manual", "day", "month"]} value={budget.period} onChange={(period) => change({ period })} />
      <Choice label="Reset timezone" values={["local", "utc"]} value={budget.timezone} onChange={(timezone) => change({ timezone })} />
      <ModelField label="Known next reset (manual periods only; leave blank if unknown)">
        <input className="connector-input" type="datetime-local" value={budget.resetsAt ? localTime(budget.resetsAt) : ""}
          onChange={(event) => change({ resetsAt: event.target.value ? new Date(event.target.value).getTime() : undefined })} />
      </ModelField>
      <button type="button" className="button" onClick={() => change({ since: Date.now(), used: 0, resetsAt: undefined })}>Start tracking now / acknowledge reset</button>
      <button type="button" className="button" onClick={onRemove}>Remove budget</button>
    </fieldset>
  );
}

function BudgetFields() {
  const [connector, setConnector] = useState<SmartConnector>("opencode");
  const { settings } = smartState;
  if (!settings) return null;
  const budgets = settings.usageBudgets ?? [];
  return (
    <>
      {budgets.map((budget, index) => (
        <BudgetRow key={index} budget={budget} index={index} onRemove={() => { settings.usageBudgets?.splice(index, 1); settingsSignal.changed(); }} />
      ))}
      <ModelField label="Connector">
        <select className="connector-input" value={connector} onChange={(event) => setConnector(event.target.value as SmartConnector)}>
          {Object.entries(connectorNames).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </ModelField>
      <button type="button" className="button" onClick={() => {
        (settings.usageBudgets ??= []).push({
          connector, provider: connector, model: "", unit: connector === "freebuff" ? "hours" : "requests", limit: 1, used: 0,
          since: Date.now(), period: connector === "github-copilot" ? "day" : "manual", timezone: "local",
        });
        settingsSignal.changed();
      }}>Add usage budget</button>
    </>
  );
}

export function BudgetForm() {
  settingsSignal.use();
  return (
    <form id="usage-budget-form" onSubmit={(event) => { event.preventDefault(); void saveBudgets(); }}>
      <div id="usage-budget-fields"><BudgetFields /></div>
      <button type="submit" className="button button-primary">Save usage budgets</button>
      <p id="usage-budget-status" role="status">{smartState.budgetStatus}</p>
    </form>
  );
}
