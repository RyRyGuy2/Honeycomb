import type { QuotaWindow, SmartConnector, SmartWorkerOption } from "./contracts.js";

/** OpenCode can connect to separate provider accounts; other connectors share their own account. */
export function usageProvider(connector: string, model: string) {
  return connector === "opencode" || connector === "kilo" ? model.split("/")[0] || connector : connector;
}

export function quotaApplies(window: QuotaWindow, connector: string, model: string) {
  if (window.provider && window.provider !== usageProvider(connector, model)) return false;
  if (window.models && !window.models.includes(model)) return false;
  if (connector === "opencode" && window.id.startsWith("opencode-go:") && usageProvider(connector, model) !== "opencode-go") return false;
  return true;
}

export function groupWorkerOptions(options: readonly SmartWorkerOption[]) {
  const groups = new Map<string, { id: string; connector: SmartConnector; provider: string; options: SmartWorkerOption[] }>();
  for (const option of options) {
    const provider = usageProvider(option.connector, option.model);
    const id = `${option.connector}:${provider}`;
    let group = groups.get(id);
    if (!group) { group = { id, connector: option.connector, provider, options: [] }; groups.set(id, group); }
    group.options.push(option);
  }
  return [...groups.values()];
}
