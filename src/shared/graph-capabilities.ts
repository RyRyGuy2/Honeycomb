import type { WorkspaceMode } from "./contracts.js";
import { isCliProvider, supportsWorktreeEditing } from "./editing.js";
import { isEditOnlyAgent } from "./free-agents.js";

/**
 * What a graph agent's connector can actually do in Honeycomb. Every row describes
 * the adapter in this repository, never what a provider's own documentation claims,
 * so an unavailable control is hidden or explained instead of promised.
 */
export const CAPABILITY_PROVENANCE = "Honeycomb's connector adapters in this repository, exercised by the existing provider and run-service tests.";

export interface GraphCapabilityFact {
  supported: boolean;
  /** Why Honeycomb cannot offer this control. Present whenever `supported` is false. */
  reason?: string;
}

export interface GraphCapabilities {
  providerId: string;
  label: string;
  chat: boolean;
  code: boolean;
  editing: boolean;
  modelChoice: boolean;
  effortChoice: boolean;
  honeycombFollowUp: boolean;
  cancellation: boolean;
  /** A provider-owned session Honeycomb can reattach to. Not implemented for any connector. */
  nativeResume: GraphCapabilityFact;
  /** Injecting a message into a running provider turn. */
  liveSteering: GraphCapabilityFact;
  /** Structured child or subagent lifecycle events from the provider. */
  childEvents: GraphCapabilityFact;
  /** Live delivery to a running agent instead of the next queued turn. */
  directMessaging: GraphCapabilityFact;
  pause: GraphCapabilityFact;
  contextMetrics: GraphCapabilityFact;
}

const LABELS: Record<string, string> = {
  codex: "Codex", opencode: "OpenCode", claude: "[CC]", antigravity: "Google Antigravity",
  "github-copilot": "GitHub Copilot", freecode: "Freecode", kilo: "Kilo Code", kiro: "Kiro CLI",
  codebuddy: "CodeBuddy Code", junie: "Junie CLI", cline: "Cline CLI", darce: "Darce",
  cursor: "Cursor / Grok Build", devin: "Devin CLI", vibe: "Mistral Vibe", omi: "Omi CLI",
  alysis: "Alysis Code", clixad: "Clixad", hermes: "Hermes Agent", nous: "Nous Portal via Hermes",
  freebuff: "Freebuff", "windows-copilot": "Microsoft Copilot for Windows", "copilot-web": "Copilot Web",
};

/** Connectors Honeycomb hands a thinking level to. */
const EFFORT_PROVIDERS = new Set(["codex", "opencode", "claude"]);
const CHAT_PROFILE = /^chat:[a-z0-9-]{1,64}$/i;

function unavailable(reason: string): GraphCapabilityFact {
  return { supported: false, reason };
}

/** Rows are computed, not stored, so a connector that gains a path is described once. */
export function graphCapabilities(providerId: string): GraphCapabilities {
  const cli = isCliProvider(providerId);
  const chatProfile = CHAT_PROFILE.test(providerId);
  const manual = providerId === "freebuff" || providerId === "freecode";
  return {
    providerId,
    label: LABELS[providerId] ?? (chatProfile ? "Chat connection" : providerId || "No connector"),
    chat: cli || chatProfile || providerId === "windows-copilot" || providerId === "copilot-web",
    code: cli || providerId === "freebuff",
    editing: supportsWorktreeEditing(providerId),
    modelChoice: Boolean(providerId) && !manual,
    effortChoice: cli && EFFORT_PROVIDERS.has(providerId),
    honeycombFollowUp: Boolean(providerId) && !manual,
    cancellation: Boolean(providerId) && !manual,
    nativeResume: unavailable("Honeycomb starts a new turn with bounded Honeycomb context; it cannot reattach to a provider session."),
    liveSteering: unavailable("A message reaches an agent at its next turn, never inside a running provider turn."),
    childEvents: unavailable("Honeycomb records the tasks and messages it manages itself; provider-native children are not observed."),
    directMessaging: unavailable("Graph messages are queued for the target's next safe turn."),
    pause: unavailable("A running provider turn can be stopped, not paused and resumed."),
    contextMetrics: unavailable("Context usage is omitted unless a provider reports it, rather than estimated."),
  };
}

/** One line per limitation that matters for this agent, for the inspector. */
export function graphCapabilityNotes(agent: { providerId: string; mode: WorkspaceMode; edit: boolean }): string[] {
  const capabilities = graphCapabilities(agent.providerId);
  if (!agent.providerId) return ["Choose a connector to see what this agent can do."];
  const notes: string[] = [];
  if (agent.mode === "code" && !capabilities.code) notes.push(`${capabilities.label} supports Chat only in Honeycomb.`);
  if (agent.mode === "chat" && !capabilities.chat) notes.push(`${capabilities.label} runs in Code mode only.`);
  if (agent.edit && !capabilities.editing) notes.push(`${capabilities.label} cannot edit inside a Honeycomb worktree.`);
  if (agent.providerId === "freebuff") notes.push("Freebuff stays a manual handoff. Run it from a workflow or the Freebuff panel.");
  if (isEditOnlyAgent(agent.providerId)) notes.push("This connector runs editing tasks only, so the agent must edit in a worktree.");
  if (!capabilities.effortChoice) notes.push("Honeycomb has no thinking-level control for this connector; leave the level blank.");
  return notes;
}

/** The inspector's read-only capability table. Unavailable controls say so instead of disappearing silently. */
export function graphCapabilityFacts(value: GraphCapabilities): Array<[string, string]> {
  const yesNo = (supported: boolean) => (supported ? "Yes" : "No");
  return [
    ["Chat", yesNo(value.chat)],
    ["Code", yesNo(value.code)],
    ["Edits in a worktree", yesNo(value.editing)],
    ["Model choice", yesNo(value.modelChoice)],
    ["Thinking level", yesNo(value.effortChoice)],
    ["Honeycomb follow-up", yesNo(value.honeycombFollowUp)],
    ["Stop a running turn", yesNo(value.cancellation)],
    ["Native provider resume", "Unavailable"],
    ["Live steering", "Unavailable"],
    ["Provider child events", "Unavailable"],
    ["Context percentage", "Unavailable"],
  ];
}
