import { readdir, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Run } from "../shared/contracts.js";
import { conversationId } from "../shared/conversations.js";
import { parseClaudeSessionId } from "../providers/claude.js";

/** Sessions Claude Code saved for one chat, leaving out any that another chat also uses. */
export function claudeSessionIds(chat: string, history: readonly Run[]) {
  const own = new Set<string>();
  const others = new Set<string>();
  for (const run of history) {
    const id = parseClaudeSessionId(run.session?.id);
    if (id) (conversationId(run) === chat ? own : others).add(id);
  }
  return [...own].filter((id) => !others.has(id));
}

/** Every session Claude Code saved for a Honeycomb chat. */
export function allClaudeSessionIds(history: readonly Run[]) {
  return [...new Set(history.flatMap((run) => parseClaudeSessionId(run.session?.id) ?? []))];
}

export interface SavedClaudeSession {
  /** The CLI's folder for the directory the session ran in. It can hold sessions Honeycomb did not start. */
  folder: string;
  paths: string[];
}

/** Finds the CLI's own files for these sessions: a transcript, and sometimes a folder of the same name. */
export async function findClaudeSessions(
  ids: readonly string[], config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
): Promise<SavedClaudeSession[]> {
  const names = new Set(ids.flatMap((id) => parseClaudeSessionId(id) ? [`${id}.jsonl`, id] : []));
  if (!names.size) return [];
  const projects = join(config, "projects");
  const folders = await readdir(projects, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(folders.filter((entry) => entry.isDirectory()).map(async ({ name }) => {
    const folder = join(projects, name);
    const files = await readdir(folder).catch(() => []);
    return { folder, paths: files.filter((file) => names.has(file)).map((file) => join(folder, file)) };
  }));
  return found.filter(({ paths }) => paths.length);
}

/** Deletes only the given sessions, then the CLI's folder for them if nothing else is left in it. */
export async function deleteClaudeSessions(sessions: readonly SavedClaudeSession[]) {
  for (const { folder, paths } of sessions) {
    for (const path of paths) await rm(path, { recursive: true, force: true });
    // rmdir refuses a folder that still has something in it.
    await rmdir(join(folder, "memory")).catch(() => {});
    await rmdir(folder).catch(() => {});
  }
}
