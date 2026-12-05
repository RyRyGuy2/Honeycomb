import type { ModelCatalog } from "../shared/contracts.js";
import type { FreeAgentId } from "../shared/free-agents.js";
import { providers, checkProvider, providerEnvironment } from "./index.js";
import { runProcess } from "../service/process.js";

export async function listFreeAgentModels(id: FreeAgentId, selected: string, signal: AbortSignal): Promise<ModelCatalog> {
  if (id !== "kilo") return { models: selected ? [{ id: selected, name: selected, available: true, online: false }] : [], selected,
    localError: id === "devin" ? "Select an explicit Devin model to override its CLI default. Confirm CLI entitlement and pricing in your account; a recurring free CLI allowance is unconfirmed."
      : id === "clixad" ? "Uses your signed-in Clixad model. Select a free budget model in Clixad first. Headless runs support Chat and read-only review only."
      : id === "vibe" ? "Uses your configured Vibe model. Free automation requires the special Vibe CLI key, not a generic Studio API key."
      : "Uses your signed-in CLI's saved model. Select the free tier in the CLI before using Honeycomb." };
  try {
    const provider = providers.get(id)!;
    const { executable, connector } = await checkProvider(provider, signal);
    if (!executable) throw new Error(connector.detail ?? "Install Kilo Code and sign in first.");
    const result = await runProcess({ ...executable, args: [...executable.args, "models"], env: providerEnvironment(provider), signal, timeoutMs: 12_000 });
    if (result.code !== 0 || result.stopped) throw new Error("Could not list Kilo models. Run kilo and select a free model with /models.");
    const ids = [...new Set(result.output.split(/\r?\n/).map((line) => line.trim()).filter((line) =>
      /^[\w.-]+\/[\w.:+@/-]+$/.test(line)))];
    return { models: ids.map((model) => ({ id: model, name: model, available: true, online: false,
      ...(/(?:\/free|:free|-free)$/i.test(model) ? { price: { input: 0, output: 0 } } : {}) })), selected,
      ...(!ids.length ? { localError: "Kilo returned no model IDs. Sign in and configure Auto Free with /models." } : {}) };
  } catch (error) {
    return { models: selected ? [{ id: selected, name: selected, available: true, online: false }] : [], selected,
      localError: error instanceof Error ? error.message : "Could not list Kilo models." };
  }
}
