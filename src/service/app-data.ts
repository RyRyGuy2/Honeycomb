import { CLI_PROVIDER_IDS } from "../shared/contracts.js";

/**
 * Everything the desktop saves in its data folder. Factory reset, backups and exports all read this
 * list, so a new file added here is erased, backed up and exported together.
 */
export const STATE_FILES: readonly string[] = [
  "workspace.json", "workflow-runs.json", "smart-runs.json", "smart-settings.json", "commit-settings.json", "agent-runs.json",
  "usage-ledger.json", "usage-journal.jsonl", "chat-connections.json", "connector-preferences.json", "checkpoints.json", "kilo-free-only.json",
  ...CLI_PROVIDER_IDS.map((id) => `${id}-model`),
];
export const STATE_DIRECTORIES: readonly string[] = ["agent-graphs", "workflows", "usage-backups"];

/** Background run history. A running copy is open in SQLite, so it is backed up as a snapshot. */
export const RUNTIME_DATABASE = "runtime/runtime.db";

/** Kept out of backups and exports because it belongs to this installation. */
export const LOCAL_FILES: readonly string[] = ["app-settings.json", "backup-settings.json", "honeycomb.log", "honeycomb.log.1"];

/** `a/b.json`, and nothing that could name a place outside the data folder. */
export function isStatePath(path: string) {
  if (STATE_FILES.includes(path) || path === RUNTIME_DATABASE) return true;
  const [directory, ...rest] = path.split("/");
  return STATE_DIRECTORIES.includes(directory!) && rest.length > 0 &&
    rest.every((part) => /^[^\\/:*?"<>|\x00-\x1f]+$/.test(part) && !/^\.+$/.test(part) && !/[. ]$/.test(part));
}
