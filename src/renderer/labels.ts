import type {
  CliProviderId, ConnectorStatus, ConversationContextSummary, DiffFile, RunStatus, RunUsage, RunWorktree, SmartOrchestrator,
  WorkflowAgentStep, WorkflowProviderId, WorkflowRunStatus, WorkflowStepStatus,
} from "../shared/contracts.js";
import { freeAgentCatalog, freeAgentNames } from "../shared/free-agents.js";

export const installCommands = {
  codex: "npm install -g @openai/codex",
  opencode: "npm install -g @opencode/cli",
  claude: "npm install -g @anthropic-ai/claude-code@latest",
  "github-copilot": "npm install -g @github/copilot",
  freecode: "npm install -g freecode-sh",
  freebuff: "npm install -g freebuff",
  kilo: freeAgentCatalog.kilo.installCommand,
  kiro: freeAgentCatalog.kiro.installCommand,
  codebuddy: freeAgentCatalog.codebuddy.installCommand,
  junie: freeAgentCatalog.junie.installCommand,
  cline: freeAgentCatalog.cline.installCommand,
  darce: freeAgentCatalog.darce.installCommand,
  cursor: freeAgentCatalog.cursor.installCommand,
  devin: freeAgentCatalog.devin.installCommand,
  vibe: freeAgentCatalog.vibe.installCommand, omi: freeAgentCatalog.omi.installCommand,
  alysis: freeAgentCatalog.alysis.installCommand, clixad: freeAgentCatalog.clixad.installCommand, hermes: freeAgentCatalog.hermes.installCommand, nous: freeAgentCatalog.nous.installCommand,
} satisfies Record<Exclude<CliProviderId, "antigravity"> | "freebuff", string>;

export const statusLabels = {
  running: "Running",
  stopping: "Stopping",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Stopped",
} satisfies Record<RunStatus, string>;
export const connectorLabels = {
  detected: "Detected",
  missing: "Not installed",
  unavailable: "Unavailable",
  checking: "Checking",
} satisfies Record<ConnectorStatus, string>;
export const connectorDescriptions = {
  codex: "Uses the Codex CLI’s read-only sandbox.",
  opencode: "Uses OpenCode’s scoped agent permissions to read, search and edit in a worktree.",
  claude: "Uses Claude Code to read and search projects, and to edit files and run commands in a Git worktree. MCP servers and project settings are off.",
  antigravity: "Uses the agy CLI for Chat and project review in plan mode. Run agy in a terminal to sign in.",
  "github-copilot": "Uses the copilot CLI for Chat, read-only project review, and editing in a Git worktree. Run copilot login in a terminal to sign in.",
  freecode: "Interactive terminal only, so runs cannot be automated. Install freecode-sh, then choose Use Freecode to open it in an editing worktree on Windows and paste your prompt yourself.",
  kilo: freeAgentCatalog.kilo.signIn + " " + freeAgentCatalog.kilo.allowance,
  kiro: freeAgentCatalog.kiro.signIn + " " + freeAgentCatalog.kiro.allowance,
  codebuddy: freeAgentCatalog.codebuddy.signIn + " " + freeAgentCatalog.codebuddy.allowance,
  junie: freeAgentCatalog.junie.signIn + " " + freeAgentCatalog.junie.allowance,
  cline: freeAgentCatalog.cline.signIn + " " + freeAgentCatalog.cline.allowance,
  darce: freeAgentCatalog.darce.signIn + " " + freeAgentCatalog.darce.allowance,
  cursor: freeAgentCatalog.cursor.signIn + " " + freeAgentCatalog.cursor.allowance,
  devin: freeAgentCatalog.devin.signIn + " " + freeAgentCatalog.devin.allowance,
  vibe: freeAgentCatalog.vibe.signIn + " " + freeAgentCatalog.vibe.allowance,
  omi: freeAgentCatalog.omi.signIn + " " + freeAgentCatalog.omi.allowance,
  alysis: freeAgentCatalog.alysis.signIn + " " + freeAgentCatalog.alysis.allowance,
  clixad: freeAgentCatalog.clixad.signIn + " " + freeAgentCatalog.clixad.allowance,
  hermes: freeAgentCatalog.hermes.signIn + " " + freeAgentCatalog.hermes.allowance,
  nous: freeAgentCatalog.nous.signIn + " " + freeAgentCatalog.nous.allowance,
} satisfies Record<CliProviderId, string>;
export const providerNames = {
  codex: "Codex",
  opencode: "OpenCode",
  claude: "Claude Code",
  antigravity: "Google Antigravity CLI",
  "github-copilot": "GitHub Copilot CLI",
  freecode: "Freecode",
  freebuff: "Freebuff",
  ...freeAgentNames,
} satisfies Record<WorkflowProviderId, string>;
const usageLabels = [
  ["inputTokens", "Input tokens"],
  ["outputTokens", "Output tokens"],
  ["cachedTokens", "Cached input"],
  ["costUsd", "Reported cost"],
] as const satisfies ReadonlyArray<readonly [keyof RunUsage, string]>;
export const number = new Intl.NumberFormat();
const usd = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", maximumFractionDigits: 4,
});

export const diffLabels = {
  added: "Added", modified: "Modified", deleted: "Deleted", renamed: "Renamed",
} satisfies Record<DiffFile["status"], string>;
export const worktreeLabels = {
  active: "In worktree", kept: "Kept for later", applied: "Applied to project", discarded: "Discarded",
} satisfies Record<RunWorktree["state"], string>;

export const workflowStatusLabels = {
  running: "Running",
  waiting: "Waiting for review",
  stopping: "Stopping",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Stopped",
  interrupted: "Interrupted",
} satisfies Record<WorkflowRunStatus, string>;
export const workflowStepLabels = {
  pending: "Pending",
  running: "Running",
  waiting: "Waiting for review",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Stopped",
  skipped: "Skipped",
} satisfies Record<WorkflowStepStatus, string>;

export function countLabel(count: number, label: string) {
  return `${count} ${label}${count === 1 ? "" : "s"}`;
}

export function commitLabel(commit: string) {
  return commit.slice(0, 10);
}

export function effortLabel(value: string) {
  if (value === "xhigh") return "Extra high";
  if (!value) return "Default";
  return value.charAt(0).toUpperCase() + value.slice(1).replace(/[_-]/g, " ");
}

export function contextLabel(summary: ConversationContextSummary) {
  if (summary.resumed) return `resumed the CLI's saved session (${countLabel(summary.includedTurns, "earlier turn")})`;
  const included = `${countLabel(summary.includedTurns, "earlier turn")} included`;
  const limits = [];
  if (summary.shortenedTurns) limits.push(`${summary.shortenedTurns} shortened`);
  if (summary.omittedTurns) limits.push(`${summary.omittedTurns} omitted`);
  return limits.length ? `${included} (${limits.join(", ")})` : included;
}

export function usageRows(usage?: RunUsage): Array<[string, string]> {
  return usageLabels.flatMap(([key, label]) => {
    const value = usage?.[key];
    return typeof value === "number" && Number.isFinite(value) ? [[label, (key === "costUsd" ? usd : number).format(value)]] : [];
  });
}

export function workflowAgentLabel(step: WorkflowAgentStep) {
  return step.providerId === "freebuff" ? `Freebuff · ${step.model || "manual handoff"}`
    : `${providerNames[step.providerId]} · ${step.model || "Connector default"}`;
}

export function workflowAgentAccess(step: WorkflowAgentStep) {
  if (step.providerId === "freebuff") return step.edit ? "Manual · edit in worktree" : "Manual";
  if (step.edit) return "Code · edit in worktree";
  return step.mode === "code" ? "Code · read-only" : "Chat · no project access";
}

export function orchestratorLabel(route: SmartOrchestrator) {
  return `${providerNames[route.connector]} · ${route.model || "CLI default"}`;
}
