import { CLI_PROVIDER_IDS } from "./contracts.js";
import type { CliProviderId } from "./contracts.js";

export function isCliProvider(provider: unknown): provider is CliProviderId {
  return CLI_PROVIDER_IDS.some((id) => id === provider);
}

/** Connectors whose CLI can be launched unattended to edit and test inside a Honeycomb Git worktree. */
export type WorktreeEditingProvider = "codex" | "opencode" | "claude" | "github-copilot" | "kilo" | "kiro" | "codebuddy" | "junie" | "cline" | "darce" | "cursor" | "devin" | "vibe" | "omi" | "alysis" | "hermes" | "nous";

export function supportsWorktreeEditing(provider: unknown): provider is WorktreeEditingProvider {
  return provider === "codex" || provider === "opencode" || provider === "claude" || provider === "github-copilot" ||
    provider === "kilo" || provider === "kiro" || provider === "codebuddy" || provider === "junie" || provider === "cline" ||
    provider === "darce" || provider === "cursor" || provider === "devin" || provider === "vibe" || provider === "omi" || provider === "alysis" || provider === "hermes" || provider === "nous";
}

/** Only branches with this prefix were created by Honeycomb, and only they may be deleted. */
export const WORKTREE_BRANCH_PREFIX = "honeycomb/edit-";

export const FREEBUFF_EXPORT_PATTERN = /^freebuff-result(?:-\d{13})?\.md$/;
