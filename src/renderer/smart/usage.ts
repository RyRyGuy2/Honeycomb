import type { ConnectorQuota, RunUsage, SmartConnector } from "../../shared/contracts.js";
import { errorText } from "../dom.js";
import { createSignal } from "../signal.js";
import { api } from "../state.js";
import { connectorNames } from "./labels.js";

export type UsagePeriod = "hour" | "day" | "week";
export interface Activity { name: string; connector: string; model: string; at: number; usage: RunUsage; count: number }

export const usageSignal = createSignal();
export const usage = {
  period: "day" as UsagePeriod,
  quotas: [] as ConnectorQuota[],
  busy: false,
  status: "",
  exportStatus: "",
  /** The last finished load. The cards keep showing it while another one runs. */
  shown: undefined as { period: UsagePeriod; now: number; threshold: number; activity: Activity[] } | undefined,
};
let request = 0;

/** Loads run history for the chosen period and refreshes the cards. */
export async function refreshActivity() {
  const current = ++request;
  const { period } = usage;
  const now = Date.now();
  const threshold = now - (period === "hour" ? 1 : period === "week" ? 56 : 7) * 86_400_000;
  let activity: Activity[] = [];
  try {
    for (let offset = 0; ; offset += 1_000) {
      const page = await api.usageHistory({ from: threshold, to: now, granularity: "hour", limit: 1_000, offset });
      if (current !== request) return;
      activity.push(...page.map((row) => ({
        name: connectorNames[row.connector as SmartConnector] ?? row.connector,
        connector: row.connector, model: row.model || "CLI default", at: row.bucketAt, count: row.runs,
        usage: { inputTokens: row.input, outputTokens: row.output, cachedTokens: row.cached, costUsd: row.costUsd },
      })));
      if (page.length < 1_000) break;
    }
  } catch (error) {
    if (current !== request) return;
    activity = usage.shown?.activity ?? [];
    usage.status = `Usage history could not be refreshed: ${errorText(error)}`;
  }
  usage.shown = { period, now, threshold, activity };
  usageSignal.changed();
}

export async function refreshQuota(force: boolean) {
  if (usage.busy) return;
  usage.busy = true;
  usage.status = "Checking connector quota…";
  usageSignal.changed();
  try {
    usage.quotas = await api.connectorQuotas(force);
    usage.status = "";
  } catch (error) {
    usage.status = errorText(error);
  } finally {
    usage.busy = false;
    usageSignal.changed();
    void refreshActivity();
  }
}

export function setPeriod(period: UsagePeriod) {
  usage.period = period;
  usageSignal.changed();
  void refreshActivity();
}

export function setQuotaStatus(status: string) {
  usage.status = status;
  usageSignal.changed();
}

function setExportStatus(status: string) {
  usage.exportStatus = status;
  usageSignal.changed();
}

export async function exportUsage(format: "json" | "csv") {
  try {
    const saved = await api.exportUsage(format);
    setExportStatus(!saved ? "" : format === "json" ? "Usage history exported." : "CSV summary exported.");
  } catch (error) {
    setExportStatus(errorText(error));
  }
}

export async function importUsage() {
  try {
    const result = await api.importUsage();
    if (!result) return;
    setExportStatus(`Imported ${result.added} ${result.added === 1 ? "record" : "records"}${result.rejected ? `; ${result.rejected} were not valid` : ""}.`);
    void refreshQuota(false);
  } catch (error) {
    setExportStatus(errorText(error));
  }
}
