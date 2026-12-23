import type { SmartConnector, SmartSettings } from "../../shared/contracts.js";
import type { RoutingPolicy } from "../../shared/routing-policy.js";
import { errorText } from "../dom.js";
import { createSignal } from "../signal.js";
import { api } from "../state.js";
import { refreshActivity, refreshQuota } from "./usage.js";

export const settingsSignal = createSignal();
export const smartState = {
  /** The editable copy. Nothing applies until one of the forms saves it. */
  settings: undefined as SmartSettings | undefined,
  status: "",
  budgetStatus: "",
  /** A budget whose allowance should be focused once it is shown. */
  focusBudget: undefined as number | undefined,
};
let busy = false;

export function setSmartStatus(status: string) {
  smartState.status = status;
  settingsSignal.changed();
}

/** Loads settings once; later visits keep unsaved changes. */
export function openSmartSettings() {
  void refreshActivity();
  void refreshQuota(false);
  if (smartState.settings || busy) return;
  busy = true;
  void api.smartSettings().then((saved) => { smartState.settings = saved; })
    .catch((error) => { smartState.status = errorText(error); })
    .finally(() => { busy = false; settingsSignal.changed(); });
}

export function ensurePolicy(settings: SmartSettings): RoutingPolicy {
  return settings.routingPolicy ??= {
    schemaVersion: 1, id: "default", revision: 1, name: "Default policy",
    workerRoutes: [], coordinatorRoutes: [], fallback: "same-model",
    allowedBilling: ["free", "included"], budgets: { maxRouteChanges: 8, maxTransientRetries: 2 },
  };
}

export async function saveSettings() {
  const { settings } = smartState;
  if (!settings || busy) return;
  busy = true;
  // The saved policy keeps a rising revision, and an empty order is not saved.
  if (settings.routingPolicy) {
    settings.routingPolicy = settings.routingPolicy.workerRoutes.length
      ? { ...settings.routingPolicy, revision: settings.routingPolicy.revision + 1 }
      : undefined;
  }
  try {
    smartState.settings = await api.saveSmartSettings(settings);
    smartState.status = "Smart settings saved.";
  } catch (error) {
    smartState.status = errorText(error);
  } finally {
    busy = false;
    settingsSignal.changed();
  }
}

export async function saveBudgets() {
  const { settings } = smartState;
  if (!settings || busy) return;
  busy = true;
  smartState.budgetStatus = "Saving budgets…";
  settingsSignal.changed();
  try {
    smartState.settings = await api.saveSmartSettings(settings);
    settingsSignal.changed();
    await refreshQuota(false);
    smartState.budgetStatus = "Usage budgets saved.";
  } catch (error) {
    smartState.budgetStatus = errorText(error);
  } finally {
    busy = false;
    settingsSignal.changed();
  }
}

/** Credit-only connectors: pre-fill one monthly credit budget so the ring can show the allocation. */
export async function openCreditBudget(connector: SmartConnector) {
  try {
    smartState.settings ??= await api.smartSettings();
  } catch (error) {
    smartState.budgetStatus = errorText(error);
    settingsSignal.changed();
    return;
  }
  const budgets = smartState.settings.usageBudgets ??= [];
  let index = budgets.findIndex((item) => item.connector === connector && !item.model && item.unit === "credits" && item.period === "month");
  if (index < 0) {
    index = budgets.length;
    budgets.push({ connector, provider: connector, model: "", unit: "credits", period: "month", timezone: "local", limit: 1, used: 0, since: Date.now() });
  }
  smartState.focusBudget = index;
  smartState.budgetStatus = "Enter the allocated credits, then save the budgets.";
  settingsSignal.changed();
}
