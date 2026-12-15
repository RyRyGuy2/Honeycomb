import { CLI_PROVIDER_IDS } from "./contracts.js";
import type { CliProviderId } from "./contracts.js";
import { supportsWorktreeEditingConnector } from "./connector-roles.js";
import type { WorktreeEditingProvider } from "./connector-roles.js";

export type { WorktreeEditingProvider } from "./connector-roles.js";

export function isCliProvider(provider: unknown): provider is CliProviderId {
  return CLI_PROVIDER_IDS.some((id) => id === provider);
}

/** Connectors whose CLI can be launched unattended to edit and test inside a Honeycomb Git worktree. */
export function supportsWorktreeEditing(provider: unknown): provider is WorktreeEditingProvider {
  return supportsWorktreeEditingConnector(provider);
}

/** Only branches with this prefix were created by Honeycomb, and only they may be deleted. */
export const WORKTREE_BRANCH_PREFIX = "honeycomb/edit-";

export const FREEBUFF_EXPORT_PATTERN = /^freebuff-result(?:-\d{13})?\.md$/;
