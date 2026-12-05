import type { ModelCatalog } from "../shared/contracts.js";
import type { FreeAgentId } from "../shared/free-agents.js";
import { providers, checkProvider, providerEnvironment } from "./index.js";
import { asRecord } from "../shared/records.js";
import { runProcess } from "../service/process.js";

export function mergeKiloModels(localOutput: string, catalog: unknown, freeOnly: boolean): ModelCatalog["models"] {
  const entries = asRecord(catalog)?.data;
  if (!Array.isArray(entries)) throw new Error("Kilo returned an invalid pricing catalog.");
  const free = new Map<string, string>();
  for (const item of entries) {
    const entry = asRecord(item), pricing = asRecord(entry?.pricing);
    const zero = (value: unknown) => (typeof value === "number" && value === 0) || (typeof value === "string" && /^0+(?:\.0+)?$/.test(value));
    if (typeof entry?.id !== "string" || entry.isFree !== true || !zero(pricing?.prompt) || !zero(pricing?.completion)) continue;
    free.set(`kilo/${entry.id}`, typeof entry.name === "string" ? entry.name : entry.id);
  }
  const ids = [...new Set(localOutput.split(/\r?\n/).map(line => line.trim()).filter(line => /^[\w.-]+\/[\w.:+@/-]+$/.test(line)))];
  return ids.filter(id => !freeOnly || free.has(id)).map(id => ({ id, name: free.get(id) ?? id, available: true, online: free.has(id),
    ...(free.has(id) ? { price: { input: 0, output: 0 } } : {}) })).sort((a, b) => Number(Boolean(b.price)) - Number(Boolean(a.price)) || a.name.localeCompare(b.name));
}

async function kiloCatalog(signal: AbortSignal): Promise<unknown> {
  const response = await fetch("https://ai-gateway.kilo.ai/api/v1/models", { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), credentials: "omit" });
  if (!response.ok) throw new Error("Kilo's live pricing catalog is unavailable.");
  const text = await response.text();
  if (text.length > 8_000_000) throw new Error("Kilo's pricing catalog is too large.");
  return JSON.parse(text) as unknown;
}

export async function listFreeAgentModels(id: FreeAgentId, selected: string, signal: AbortSignal, freeOnly = true): Promise<ModelCatalog> {
  if (id === "nous") return { models: [{ id: "nvidia/nemotron-3-ultra:free", name: "Nemotron 3 Ultra (free; confirm in Nous Portal)", available: true, online: true }], selected,
    localError: "Uses your Hermes Nous Portal login. This model is documented as free; availability and account limits must be confirmed in Nous Portal. Usage is shared with other Hermes sessions." };
  if (id !== "kilo") return { models: selected ? [{ id: selected, name: selected, available: true, online: false }] : [], selected,
    localError: id === "devin" ? "Select an explicit Devin model to override its CLI default. Confirm CLI entitlement and pricing in your account; a recurring free CLI allowance is unconfirmed."
      : id === "clixad" ? "Uses your signed-in Clixad model. Select a free budget model in Clixad first. Headless runs support Chat and read-only review only."
      : id === "vibe" ? "Uses your configured Vibe model. Free automation requires the special Vibe CLI key, not a generic Studio API key."
      : "Uses your signed-in CLI's saved model. Select the free tier in the CLI before using Honeycomb." };
  try {
    const provider = providers.get(id)!;
    const { executable, connector } = await checkProvider(provider, signal);
    if (!executable) throw new Error(connector.detail ?? "Install Kilo Code and sign in first.");
    const [result, pricing] = await Promise.all([
      runProcess({ ...executable, args: [...executable.args, "models"], env: providerEnvironment(provider), signal, timeoutMs: 20_000, outputLimit: 2_000_000 }),
      kiloCatalog(signal).then(value => ({ value }), () => ({ value: undefined })),
    ]);
    if (result.code !== 0 || result.stopped) throw new Error("Could not list Kilo models. Refresh or check Kilo's sign-in.");
    const onlineError = pricing.value === undefined ? "Could not verify current Kilo pricing. Free models are hidden until the catalog is available." : undefined;
    const models = pricing.value === undefined ? (freeOnly ? [] : mergeKiloModels(result.output, { data: [] }, false)) : mergeKiloModels(result.output, pricing.value, freeOnly);
    const validSelection = !freeOnly || models.some(model => model.id === selected);
    return { models, selected: validSelection ? selected : "", freeOnly,
      ...(onlineError ? { onlineError } : {}),
      ...(!validSelection && selected ? { localError: "Your saved Kilo model is not currently verified free. Choose a free model or show all models." } : {}),
      ...(!models.length && !onlineError ? { localError: "No matching free models were found in your Kilo CLI. Refresh models or check Kilo's setup." } : {}),
    };
  } catch (error) {
    return { models: [], selected: freeOnly ? "" : selected, freeOnly,
      localError: error instanceof Error ? error.message : "Could not list Kilo models." };
  }
}
