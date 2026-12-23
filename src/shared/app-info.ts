export const MIN_BACKUP_PASSPHRASE = 12;

export interface BackupStatus {
  enabled: boolean;
  folder?: string;
  lastBackupAt?: string;
  /** Why the latest backup failed. */
  error?: string;
}

export interface UpdateStatus {
  automatic: boolean;
  checkedAt?: string;
  /** Set only when a newer version than the installed one is published. */
  available?: { version: string; required: boolean };
}

export interface AccountName { email: string; name: string }

export interface AccountStatus {
  /** This copy of Honeycomb has a Google client, so people can sign in. */
  available: boolean;
  user?: AccountName;
  /** Nobody is signed in, and the user has not chosen to go on without an account. */
  ask: boolean;
}

export interface AppInfo {
  account: AccountStatus;
  version: string;
  /** The name of a separate test copy, or nothing for the normal app. */
  profile?: string;
  updates: UpdateStatus;
  /** The getting-started list was closed by the user. */
  welcomed: boolean;
  /** The user confirmed their age and accepted the current terms. */
  agreed: boolean;
}

export const LEGAL_DOCUMENTS = { privacy: "Privacy policy", terms: "Terms of use" } as const;
/** Change this when the terms or privacy policy change in a way people must accept again. */
export const TERMS_VERSION = "2026-12-22.3";
export const MINIMUM_AGE = 13;
export type LegalDocument = keyof typeof LEGAL_DOCUMENTS;

/** A separate copy of Honeycomb's data for testing, chosen with `--profile=<name>`. */
export function parseProfile(value: string) {
  if (!value) return undefined;
  if (!/^[a-z][a-z0-9-]{0,19}$/.test(value)) throw new Error("A profile name uses up to 20 lowercase letters, digits and hyphens.");
  return value;
}
