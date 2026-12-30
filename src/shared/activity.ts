import type { Run, RunEvent } from "./contracts.js";

/**
 * Truthful description of the live activity each connector can report while a run is active.
 * The panel shows only what the adapter and provider expose; it never invents steps.
 */
export type ActivityDetail = "tools" | "text" | "lifecycle";

export interface ActivitySupport {
  detail: ActivityDetail;
  streamedText: boolean;
  note: string;
}

/** Maximum characters shown per activity entry. */
export const ACTIVITY_TEXT_LIMIT = 2_000;
/** Maximum entries shown in the live panel for one run. */
export const ACTIVITY_EVENT_LIMIT = 400;

const TOOL_NOTE = "Shows tool calls and results from the connector, plus streamed answer text.";
const LIFE_CONNECTOR_NOTE = "This connector reports start, notices and the final reply. Detailed tool activity is unavailable.";
const CHAT_NOTE = "Chat connections show the request, streamed answer text when supported, and errors. Tool activity is unavailable because the provider does not report it.";

const SUPPORT: Record<string, ActivitySupport> = {
  codex: { detail: "tools", streamedText: true, note: TOOL_NOTE },
  opencode: { detail: "tools", streamedText: true, note: TOOL_NOTE },
  claude: { detail: "tools", streamedText: true, note: TOOL_NOTE },
  antigravity: { detail: "tools", streamedText: true, note: "Shows tool updates and streamed response text from the connector." },
  "github-copilot": {
    detail: "lifecycle", streamedText: false,
    note: "GitHub Copilot CLI returns its reply at the end. Start, notices and the final reply are shown.",
  },
  freebuff: {
    detail: "lifecycle", streamedText: false,
    note: "Freebuff runs in the interactive terminal in this panel. Automated activity is not available.",
  },
  freecode: {
    detail: "lifecycle", streamedText: false,
    note: "Freecode runs in an external terminal handoff. Honeycomb shows handoff status only.",
  },
};

for (const id of ["kilo", "kiro", "codebuddy", "junie", "cline", "darce", "cursor", "devin", "vibe", "omi", "alysis", "clixad", "hermes", "nous"]) {
  SUPPORT[id] = { detail: "lifecycle", streamedText: false, note: LIFE_CONNECTOR_NOTE };
}

export function activitySupport(providerId: string): ActivitySupport {
  if (SUPPORT[providerId]) return SUPPORT[providerId]!;
  if (providerId.startsWith("chat:")) {
    return { detail: "lifecycle", streamedText: true, note: CHAT_NOTE };
  }
  return {
    detail: "lifecycle", streamedText: false,
    note: "This connector reports start, notices and the final reply. Detailed tool activity is unavailable.",
  };
}

export function activityStateLabel(state: string | undefined, fallback: "call" | "result"): string {
  if (state === "started") return "started";
  if (state === "completed") return "finished";
  if (state === "failed") return "failed";
  if (state === "awaiting-approval") return "waiting for approval";
  return fallback === "call" ? "started" : "finished";
}

/**
 * Makes untrusted provider output safe for a plain-text activity log.
 * Removes terminal escape sequences and control characters, then caps the length.
 */
export function activityText(value: unknown, limit = ACTIVITY_TEXT_LIMIT): string {
  if (typeof value !== "string") return "";
  let text = value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  text = text.trim();
  if (text.length > limit) text = `${text.slice(0, limit)}\n… [truncated]`;
  return text;
}

/**
 * Flattens a run into the ordered entries the live panel shows.
 * Message events are streamed answer text and are kept as a single updatable entry each.
 */
export function activityEntries(run: Pick<Run, "events">): RunEvent[] {
  return run.events.slice(-ACTIVITY_EVENT_LIMIT);
}

/** True when the run has at least one recorded event beyond start and finish. */
export function hasMeaningfulActivity(run: Pick<Run, "events">): boolean {
  return run.events.some((event) => !["started", "finished", "usage", "stopping"].includes(event.type));
}
