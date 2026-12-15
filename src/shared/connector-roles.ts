/**
 * Single source of truth for what each connector's Honeycomb adapter can do.
 *
 * `yes` means the adapter supports the role unattended. `manual` means the user drives the
 * provider through a handoff in that role. `no` means Honeycomb offers no path for the role.
 * These facts describe the adapters in this repository, never a vendor's own documentation.
 * Editing, workflow, graph and routing rules derive from this table instead of keeping their own
 * connector lists.
 */

export type ConnectorRole = "chat" | "review" | "edit";
export type ConnectorRoleStatus = "yes" | "manual" | "no";

/** Catalog grouping only; CLI membership and discovery stay in `contracts.ts` and `providers/`. */
export type ConnectorGroup = "cli" | "manual" | "assistant" | "chat-profile";

export interface ConnectorRoleRow {
  readonly id: string;
  readonly label: string;
  readonly group: ConnectorGroup;
  readonly roles: Readonly<Record<ConnectorRole, ConnectorRoleStatus>>;
}

export const CONNECTOR_ROLES = [
  { id: "codex", label: "Codex", group: "cli", roles: { chat: "yes", review: "yes", edit: "yes" } },
  { id: "opencode", label: "OpenCode", group: "cli", roles: { chat: "yes", review: "yes", edit: "yes" } },
  { id: "claude", label: "Claude Code", group: "cli", roles: { chat: "yes", review: "yes", edit: "yes" } },
  { id: "antigravity", label: "Google Antigravity", group: "cli", roles: { chat: "yes", review: "yes", edit: "no" } },
  { id: "github-copilot", label: "GitHub Copilot CLI", group: "cli", roles: { chat: "yes", review: "yes", edit: "yes" } },
  { id: "freecode", label: "Freecode", group: "manual", roles: { chat: "manual", review: "no", edit: "manual" } },
  { id: "kilo", label: "Kilo Code", group: "cli", roles: { chat: "yes", review: "yes", edit: "yes" } },
  { id: "kiro", label: "Kiro CLI", group: "cli", roles: { chat: "yes", review: "yes", edit: "yes" } },
  { id: "codebuddy", label: "CodeBuddy Code", group: "cli", roles: { chat: "yes", review: "yes", edit: "yes" } },
  { id: "junie", label: "Junie CLI", group: "cli", roles: { chat: "yes", review: "yes", edit: "yes" } },
  { id: "cline", label: "Cline CLI", group: "cli", roles: { chat: "no", review: "no", edit: "yes" } },
  { id: "darce", label: "Darce", group: "cli", roles: { chat: "no", review: "no", edit: "yes" } },
  { id: "cursor", label: "Cursor / Grok Build", group: "cli", roles: { chat: "no", review: "no", edit: "yes" } },
  { id: "devin", label: "Devin CLI", group: "cli", roles: { chat: "no", review: "no", edit: "yes" } },
  { id: "vibe", label: "Mistral Vibe", group: "cli", roles: { chat: "no", review: "no", edit: "yes" } },
  { id: "omi", label: "Omi CLI", group: "cli", roles: { chat: "no", review: "no", edit: "yes" } },
  { id: "alysis", label: "Alysis Code", group: "cli", roles: { chat: "no", review: "no", edit: "yes" } },
  { id: "clixad", label: "Clixad", group: "cli", roles: { chat: "yes", review: "yes", edit: "no" } },
  { id: "hermes", label: "Hermes Agent", group: "cli", roles: { chat: "no", review: "no", edit: "yes" } },
  { id: "nous", label: "Nous Portal via Hermes", group: "cli", roles: { chat: "no", review: "no", edit: "yes" } },
  { id: "freebuff", label: "Freebuff", group: "manual", roles: { chat: "manual", review: "manual", edit: "manual" } },
  { id: "windows-copilot", label: "Microsoft Copilot for Windows", group: "assistant", roles: { chat: "yes", review: "no", edit: "no" } },
  { id: "copilot-web", label: "Copilot Web", group: "assistant", roles: { chat: "yes", review: "no", edit: "no" } },
] as const satisfies readonly ConnectorRoleRow[];

type RoleRow = typeof CONNECTOR_ROLES[number];

/** Connectors whose adapter can edit and test inside a Honeycomb Git worktree. */
export type WorktreeEditingProvider = Extract<RoleRow, { roles: { edit: "yes" } }>["id"];

/** Represents every `chat:<preset>` connection profile without listing each preset here. */
export const CHAT_CONNECTION_ROLE: ConnectorRoleRow = {
  id: "chat:*", label: "Chat connection", group: "chat-profile",
  roles: { chat: "yes", review: "no", edit: "no" },
};

const ROLE_ROWS = new Map<string, ConnectorRoleRow>(CONNECTOR_ROLES.map((row) => [row.id, row]));
const CHAT_PROFILE = /^chat:[a-z0-9-]{1,64}$/i;
const NO_ROLES: Readonly<Record<ConnectorRole, ConnectorRoleStatus>> = { chat: "no", review: "no", edit: "no" };

/** The registry row for a connector id, including `chat:*` profiles. Unknown ids have no row. */
export function connectorRoleRow(id: unknown): ConnectorRoleRow | undefined {
  if (typeof id !== "string") return undefined;
  return ROLE_ROWS.get(id) ?? (CHAT_PROFILE.test(id) ? CHAT_CONNECTION_ROLE : undefined);
}

export function connectorRoles(id: unknown): Readonly<Record<ConnectorRole, ConnectorRoleStatus>> {
  return connectorRoleRow(id)?.roles ?? NO_ROLES;
}

export function connectorRoleStatus(id: unknown, role: ConnectorRole): ConnectorRoleStatus {
  return connectorRoles(id)[role];
}

/** True only for a role the adapter supports without a manual handoff. */
export function supportsConnectorRole(id: unknown, role: ConnectorRole): boolean {
  return connectorRoleStatus(id, role) === "yes";
}

export function isManualHandoffConnector(id: unknown): boolean {
  const roles = connectorRoles(id);
  return roles.chat === "manual" || roles.review === "manual" || roles.edit === "manual";
}

/** Editing-only adapters edit in a worktree and cannot review or chat. */
export function isEditOnlyConnector(id: unknown): boolean {
  const roles = connectorRoles(id);
  return roles.edit === "yes" && roles.chat === "no" && roles.review === "no";
}

export function supportsWorktreeEditingConnector(id: unknown): id is WorktreeEditingProvider {
  return supportsConnectorRole(id, "edit");
}
