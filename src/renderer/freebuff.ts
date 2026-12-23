import type { FreebuffReview, WorktreeRecord } from "../shared/contracts.js";
import { composer, focusPrompt, setPrompt } from "./composer.js";
import { messageOf } from "./dom.js";
import { handoffProvider } from "./providers.js";
import { flushChanges } from "./signal.js";
import { api, appSignal } from "./state.js";
import { chatsChanged, showError, workspace } from "./workspace.js";

/** Worktrees opened for a manual terminal handoff, and what the last check of each one found. */
export const freebuff = {
  worktrees: [] as WorktreeRecord[],
  reviews: new Map<string, FreebuffReview>(),
  errors: new Map<string, string>(),
  notices: new Map<string, string>(),
  viewedId: undefined as string | undefined,
  /** A worktree is being opened, kept or discarded, by a handoff or a run. */
  busy: false,
};
const checking = new Set<string>();

export type FreebuffAction = "send" | "fresh" | "open" | "replace" | "view" | "review" | "export" | "import" | "use-reply" | "keep" | "discard";

export function projectFreebuffWorktrees() {
  const { mode, folder } = workspace;
  return mode === "code" && folder
    ? freebuff.worktrees.filter((record) => record.freebuffProject === folder.path && record.state !== "discarded").reverse()
    : [];
}

export function pendingFreebuff() {
  const key = composer.draftKey();
  const attachment = key && composer.attachments.get(key);
  if (attachment && projectFreebuffWorktrees().some((record) => record.id === attachment.worktreeId)) return attachment;
}

/** When Freebuff or Freecode is the selected connector, only its own worktrees continue. */
export function matchesHandoff(record: WorktreeRecord) {
  const selected = handoffProvider();
  return !selected || (record.handoff === "freecode") === (selected === "freecode");
}

export function latestActiveFreebuff() {
  const records = projectFreebuffWorktrees().filter(matchesHandoff);
  const latest = records.find((record) => record.id === freebuff.viewedId) ?? records[0];
  return latest?.state === "active" && freebuff.reviews.get(latest.id)?.available !== false ? latest : undefined;
}

export function freebuffChatWorktree() {
  if (workspace.chatId) return;
  const records = projectFreebuffWorktrees();
  const id = freebuff.viewedId ?? pendingFreebuff()?.worktreeId;
  return records.find((record) => record.id === id) ?? (handoffProvider() ? records.find(matchesHandoff) : undefined);
}

async function review(id: string) {
  if (checking.has(id)) return;
  checking.add(id);
  try {
    freebuff.reviews.set(id, await api.reviewFreebuff(id));
    freebuff.errors.delete(id);
  } catch (error) {
    freebuff.errors.set(id, messageOf(error, "Honeycomb could not read the worktree."));
  } finally {
    checking.delete(id);
  }
}

/** Checks the newest handoff again, for example after returning from its terminal. */
export function refreshLatestFreebuff() {
  if (freebuff.busy) return;
  const latest = freebuffChatWorktree() ?? projectFreebuffWorktrees()[0];
  if (latest) void review(latest.id).then(chatsChanged);
}

export async function reloadWorktrees() {
  freebuff.worktrees = (await api.getState()).worktrees ?? [];
}

function attachExchange(id: string, action: "import" | "use-reply", isSameDraft: boolean, targetDraft: string | undefined) {
  const found = freebuff.reviews.get(id);
  if (!found?.available || !(action === "import" ? found.transcriptReady : found.savedExchanges.length)) {
    throw new Error("Refresh the worktree after Freebuff finishes.");
  }
  if (!targetDraft || !isSameDraft) throw new Error("Return to the original draft to attach the Freebuff exchange.");
  composer.attachments.set(targetDraft, { worktreeId: id, source: action === "import" ? "export" : "saved" });
  const suggest = !composer.prompt.trim();
  if (suggest) setPrompt("Review the Freebuff results and tell me what to do next.");
  if (handoffProvider()) composer.provider = "codex";
  appSignal.changed();
  flushChanges();
  if (suggest) (document.getElementById("prompt") as HTMLTextAreaElement | null)?.select();
  focusPrompt();
}

export async function freebuffAction(action: FreebuffAction, id?: string) {
  if (freebuff.busy) return;
  freebuff.busy = true;
  composer.error = "";
  const targetDraft = composer.draftKey();
  const targetProject = workspace.folder?.path;
  const isSameDraft = () => targetDraft === composer.draftKey() && targetProject === workspace.folder?.path && workspace.mode === "code";
  const opens = action === "open" || action === "replace" || action === "send" || action === "fresh";
  chatsChanged();
  try {
    if (opens) {
      const prompt = action === "open" || (action === "replace" && !handoffProvider()) ? "" : composer.prompt;
      // A saved worktree remembers its terminal CLI; a new one follows the selected connector.
      const known = id ? freebuff.worktrees.find((record) => record.id === id) : undefined;
      const handoff = known ? known.handoff : handoffProvider() === "freecode" ? "freecode" as const : undefined;
      const name = handoff === "freecode" ? "Freecode" : "Freebuff";
      const record = await api.openFreebuff({ prompt, id, replace: action === "replace", ...(handoff ? { handoff } : {}) });
      freebuff.notices.set(record.id, prompt.trim() ? `Prompt copied. Paste it into ${name} and press Enter.` : `${name} opened in Windows Terminal.`);
      if (targetDraft && isSameDraft()) {
        // Freecode keeps no history Honeycomb can read, so there is no exchange to attach later.
        if (handoff !== "freecode") composer.attachments.set(targetDraft, { worktreeId: record.id, source: "saved" });
        if (!workspace.chatId) freebuff.viewedId = record.id;
      }
    } else if (!id) {
      return;
    } else if (action === "view") {
      workspace.chatId = undefined;
      workspace.newProjectPath = workspace.folder?.path;
      freebuff.viewedId = id;
    } else if (action === "review") {
      await review(id);
    } else if (action === "export") {
      await api.copyFreebuffExport();
      freebuff.notices.set(id, "Export command copied. Paste and run it in Freebuff, then return here.");
    } else if (action === "import" || action === "use-reply") {
      attachExchange(id, action, isSameDraft(), targetDraft);
    } else if (action === "keep") {
      await api.keepWorktree(id);
    } else if (await api.discardWorktree(id)) {
      if (freebuff.viewedId === id) freebuff.viewedId = undefined;
      freebuff.reviews.delete(id);
      freebuff.errors.delete(id);
      freebuff.notices.delete(id);
      for (const [key, attachment] of composer.attachments) {
        if (attachment.worktreeId === id) composer.attachments.delete(key);
      }
    }
  } catch (error) {
    showError(error);
  } finally {
    try {
      await reloadWorktrees();
    } catch (error) {
      showError(error);
    }
    freebuff.busy = false;
    chatsChanged();
    if (opens) refreshLatestFreebuff();
  }
}

/** Keeps or discards a run's worktree. */
export async function worktreeAction(action: "keep" | "discard", id: string) {
  if (freebuff.busy) return;
  freebuff.busy = true;
  composer.error = "";
  chatsChanged();
  try {
    if (action === "keep") await api.keepWorktree(id);
    else await api.discardWorktree(id);
  } catch (error) {
    showError(error);
  } finally {
    freebuff.busy = false;
    chatsChanged();
  }
}
