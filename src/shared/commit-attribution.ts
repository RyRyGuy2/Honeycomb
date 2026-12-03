export interface CommitIdentity {
  name: string;
  email: string;
}

export interface CommitSettings {
  /** Credit Honeycomb as a co-author when the user's Git identity is available. */
  coAuthor: boolean;
}

export const HONEYCOMB_IDENTITY: CommitIdentity = { name: "Honeycomb", email: "honeycomb@localhost" };

export const DEFAULT_COMMIT_SETTINGS: CommitSettings = { coAuthor: true };

/** Saved settings stay compatible when the field is missing or malformed. */
export function parseCommitSettings(value: unknown): CommitSettings {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return { coAuthor: record.coAuthor !== false };
}

/** The configured Git identity authors the commit; Honeycomb only authors it when none is available. */
export function commitAuthor(identity: CommitIdentity | undefined): CommitIdentity {
  return identity ?? HONEYCOMB_IDENTITY;
}

/** Honeycomb is credited with a trailer next to the user unless the setting is off. */
export function commitMessage(subject: string, identity: CommitIdentity | undefined, settings: CommitSettings): string {
  if (!identity || !settings.coAuthor) return subject;
  return `${subject}\n\nCo-Authored-By: ${HONEYCOMB_IDENTITY.name} <${HONEYCOMB_IDENTITY.email}>`;
}
