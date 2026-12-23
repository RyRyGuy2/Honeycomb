import type { RunUsage, SmartBilling, SmartConnector, SmartStrength } from "../../shared/contracts.js";
import { freeAgentNames } from "../../shared/free-agents.js";

export const connectorNames: Record<SmartConnector, string> = {
  opencode: "OpenCode", codex: "Codex", claude: "Claude Code", antigravity: "Google Antigravity CLI",
  "github-copilot": "GitHub Copilot CLI", freebuff: "Freebuff", freecode: "Freecode",
  ...freeAgentNames,
};
export const tagLabels: Record<SmartStrength, string> = { fast: "Fast lookup", coding: "Coding", deep: "Deep reasoning" };
export const billingLabels: Record<SmartBilling, string> = { free: "Free or local", included: "Included quota", metered: "Metered" };
export const formatNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });

export function usageText(usage: RunUsage) {
  return [
    usage.inputTokens === undefined ? "" : `${formatNumber.format(usage.inputTokens)} input`,
    usage.outputTokens === undefined ? "" : `${formatNumber.format(usage.outputTokens)} output`,
    usage.cachedTokens === undefined ? "" : `${formatNumber.format(usage.cachedTokens)} cached`,
    usage.costUsd === undefined ? "" : `$${formatNumber.format(usage.costUsd)} reported cost`,
  ].filter(Boolean).join(" · ");
}
