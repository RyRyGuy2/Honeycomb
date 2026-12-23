import { useRef, useState } from "react";
import { changeProvider, composer, setThinking } from "../composer.js";
import type { composerControls } from "../composer.js";
import { saveModel } from "../connectors.js";
import type { ModelOption } from "../connectors.js";
import { effortLabel } from "../labels.js";

type Controls = ReturnType<typeof composerControls>;
const FILTER_FROM = 10;

export function ConnectorSelect({ controls }: { controls: Controls }) {
  const { options } = controls;
  return (
    <select id="provider" className="bar-select" aria-label={composer.smart ? "Orchestrator connector" : "Connector"} title="Connector"
      disabled={controls.providerDisabled} value={composer.provider} onChange={(event) => changeProvider(event.target.value)}>
      {options.placeholder && <option value="" disabled>{options.placeholder}</option>}
      {options.available.map((connector) => (
        <option key={connector.id} value={connector.id} data-chat-connector={connector.chatOnly ? "" : undefined}>{connector.name}</option>
      ))}
      <option value="freebuff" id="freebuff-provider" hidden={!options.handoffs} disabled={!options.handoffs}>Freebuff</option>
      {!options.freecodeHidden && (
        <option value="freecode" id="freecode-provider" hidden={!options.handoffs} disabled={!options.handoffs}>Freecode</option>
      )}
    </select>
  );
}

/** Lists every model of the chosen connector, with its thinking level below. */
export function ModelMenu({ controls }: { controls: Controls }) {
  const { model, thinking } = controls;
  const menu = useRef<HTMLDetailsElement>(null);
  const [filter, setFilter] = useState("");
  const standard: ModelOption[] = model.fallbackDisabled ? [] : [{ value: "", label: model.fallback }];
  const groups: Array<[string, ModelOption[]]> = [
    ["", standard], ["Free models", model.free], [model.localLabel, model.local], ["Online catalog · may require setup", model.online],
  ];
  const total = model.free.length + model.local.length + model.online.length;
  const wanted = filter.trim().toLowerCase();
  const shown = groups.map(([label, choices]) => [label, choices.filter((choice) => `${choice.label} ${choice.value}`.toLowerCase().includes(wanted))] as const)
    .filter(([, choices]) => choices.length);

  function choose(value: string) {
    if (menu.current) menu.current.open = false;
    menu.current?.querySelector("summary")?.focus();
    if (value !== model.value) void saveModel(value, "chat");
  }

  return (
    <details ref={menu} className="composer-menu" id="composer-model-menu" hidden={controls.freebuffMode} onToggle={() => setFilter("")}>
      <summary id="composer-model-summary" aria-label={`Model: ${controls.modelSummary}`} title={controls.modelSummary}>
        <span>{controls.modelSummary}</span>
      </summary>
      <div className="composer-menu-panel model-panel">
        {total > FILTER_FROM && (
          <input id="model-filter" className="connector-input" type="search" aria-label="Find a model" placeholder="Find a model"
            value={filter} onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} />
        )}
        <div id="chat-model" className="model-list" role="group" aria-label={composer.smart ? "Orchestrator model" : "Model"}>
          {shown.map(([label, choices]) => (
            <div key={label} role="group" aria-label={label || "Default"}>
              {label && <p className="model-group">{label}</p>}
              {choices.map((choice) => (
                <button key={choice.value} type="button" className="model-choice" data-model={choice.value} aria-pressed={choice.value === model.value}
                  disabled={model.disabled || choice.disabled} onClick={() => choose(choice.value)}>
                  {choice.label}
                </button>
              ))}
            </div>
          ))}
          {!shown.length && <p className="model-group">{wanted ? "No models match." : model.fallback}</p>}
        </div>
        <div className="model-thinking" hidden={controls.thinkingHidden}>
          <label htmlFor="thinking-level">Thinking level</label>
          <select id="thinking-level" className="composer-select" title={thinking.title}
            disabled={thinking.disabled} value={thinking.value} onChange={(event) => setThinking(event.target.value)}>
            <option value="">Default</option>
            {thinking.choices.map((choice) => <option key={choice} value={choice}>{effortLabel(choice)}</option>)}
          </select>
        </div>
      </div>
    </details>
  );
}
