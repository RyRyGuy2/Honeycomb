import type { CliProviderId, HoneycombApi, Run } from "../shared/contracts.js";
import { checkpointContinuationSource } from "../shared/checkpoints.js";
import type { Checkpoint } from "../shared/checkpoints.js";
import { buildContinuationPacket, continuationSource } from "../shared/continuation.js";
import { isCliProvider, supportsWorktreeEditing } from "../shared/editing.js";
import { findKeyInPatch } from "../shared/secrets.js";
import { messageOf } from "./dom.js";
import { freebuff, reloadWorktrees } from "./freebuff.js";
import { commitLabel, providerNames } from "./labels.js";
import { flushChanges } from "./signal.js";
import { api, app, appSignal } from "./state.js";
import { chatTurns, chatsChanged, focusElement, workspace } from "./workspace.js";
import { loadWorkflowRuns, showWorkflowRun } from "./workflows.js";

function dialog(id: string) {
  return document.getElementById(id) as HTMLDialogElement;
}

// Applying a worktree's changes to its project.

export const apply = {
  id: "",
  /** Approves exactly the reviewed diff. Empty while there is nothing that can be applied. */
  token: "",
  target: "",
  patch: "",
  status: "",
  /** The kind of key the changes would commit, such as "a GitHub token". */
  foundKey: undefined as string | undefined,
  busy: false,
  done: false,
};

function showReview(review: Awaited<ReturnType<HoneycombApi["reviewWorktreeApply"]>>, stale: boolean) {
  apply.token = review.patch ? review.token : "";
  apply.target = `${review.repository} · ${review.branch} at ${commitLabel(review.targetCommit)}`;
  apply.patch = review.patch;
  apply.foundKey = findKeyInPatch(review.patch);
  apply.status = (stale ? "The worktree or target changed. Review the refreshed diff. " : "") +
    (review.patch ? `Approval creates one local commit on ${review.branch}.` : "There are no changes to apply.");
  appSignal.changed();
  flushChanges();
  document.getElementById("apply-patch")?.scrollTo({ top: 0 });
}

export async function loadApplyReview(approve = false) {
  const { id } = apply;
  apply.busy = true;
  apply.status = approve ? "Checking the review and applying changes…" : "Preparing the review…";
  appSignal.changed();
  try {
    if (approve) {
      const result = await api.applyWorktree({ id, token: apply.token });
      if (result.status === "stale") showReview(result.review, true);
      else {
        apply.token = "";
        apply.done = true;
        apply.status = `Applied to ${result.branch} in commit ${commitLabel(result.commit)}.`;
        await reloadWorktrees();
        chatsChanged();
      }
    } else showReview(await api.reviewWorktreeApply(id), false);
  } catch (error) {
    apply.token = "";
    apply.status = messageOf(error, "Could not prepare or apply the review.");
  } finally {
    apply.busy = false;
    appSignal.changed();
    if (!apply.token) focusElement("apply-close");
  }
}

export function openApplyReview(id: string) {
  Object.assign(apply, { id, token: "", target: "", patch: "", status: "", foundKey: undefined, busy: true, done: false });
  appSignal.changed();
  flushChanges();
  dialog("apply-dialog").showModal();
  void loadApplyReview();
}

export function closeApplyReview() {
  dialog("apply-dialog").close();
}

// Continuing a run or a checkpoint with another connector.

const emptyContinuation = {
  runId: "", checkpointId: undefined as string | undefined,
  provider: "", model: "", effort: "", brief: "",
  includeResult: true, includeFiles: true, includeTests: true,
  previewOpen: false,
  starting: false,
  /** Replaces the usual explanation while starting, or after a failure. */
  message: "",
};
export type Continuation = typeof emptyContinuation;
export const continuation: Continuation = { ...emptyContinuation };

export function editContinuation(change: Partial<Continuation>) {
  Object.assign(continuation, change, { message: "" });
  appSignal.changed();
}

export function setPreviewOpen(open: boolean) {
  continuation.previewOpen = open;
  appSignal.changed();
}

export function continuationProviders() {
  return app.connectors.filter((entry): entry is typeof entry & { id: CliProviderId } =>
    isCliProvider(entry.id) && !entry.hidden && supportsWorktreeEditing(entry.id) && entry.status === "detected");
}

function continuationContext() {
  if (continuation.checkpointId) {
    const checkpoint = checkpoints.list.find((entry) => entry.id === continuation.checkpointId);
    return checkpoint && {
      source: checkpointContinuationSource(checkpoint),
      label: `${checkpoint.providerName ?? "Unknown connector"} · ${checkpoint.status} checkpoint`,
      continuous: Boolean(checkpoint.continuous),
    };
  }
  const run = app.runs.get(continuation.runId);
  if (!run?.worktree) return undefined;
  const goal = chatTurns(run.conversationId ?? run.id)[0]?.prompt ?? run.prompt;
  return {
    source: continuationSource(run, goal),
    label: `${run.providerName} · ${run.worktree.branch} · from ${commitLabel(run.worktree.baseCommit)}`,
    continuous: false,
  };
}

/** What the continue dialog shows for its current choices. */
export function continuationPreview() {
  const context = continuationContext();
  const continuous = context?.continuous ?? false;
  if (!context) return { continuous, label: "", packet: "The source run or checkpoint is no longer available.", status: continuation.message, ready: false };
  const { source, label } = context;
  const { brief, includeResult, includeFiles, includeTests } = continuation;
  return {
    continuous, label,
    packet: buildContinuationPacket(source, { brief, includeResult, includeFiles, includeTests }),
    status: continuation.message || (continuous
      ? `The continuous job resumes in ${source.worktreePath || "its saved worktree"} with its saved route and settings. Completed milestones are kept and are not replayed; nothing starts until you confirm.`
      : `The next connector runs in ${source.worktreePath || "this worktree"}. The previous writer must be finished, and the project access is edit in the shared worktree.`),
    ready: continuous || Boolean(continuation.provider),
  };
}

function openContinuation(source: { runId: string } | { checkpointId: string }) {
  Object.assign(continuation, emptyContinuation, { provider: continuationProviders()[0]?.id ?? "" }, source);
  appSignal.changed();
  flushChanges();
  dialog("continue-dialog").showModal();
  document.getElementById(continuationPreview().continuous ? "continue-start" : "continue-brief")?.focus();
}

export function continueRun(run: Run) {
  if (run.worktree) openContinuation({ runId: run.id });
}

export function resumeCheckpoint(checkpoint: Checkpoint) {
  openContinuation({ checkpointId: checkpoint.id });
}

export function closeContinuation() {
  dialog("continue-dialog").close();
}

export async function startContinuation() {
  const { ready, continuous } = continuationPreview();
  if (!ready || continuation.starting) return;
  const { runId, checkpointId, includeResult, includeFiles, includeTests } = continuation;
  const providerId = continuation.provider as CliProviderId;
  continuation.starting = true;
  continuation.message = continuous
    ? "Restoring the continuous job from its checkpoint…"
    : `Starting ${providerNames[providerId]} in the shared worktree…`;
  appSignal.changed();
  const options = {
    model: continuation.model.trim(), effort: continuation.effort.trim(), brief: continuation.brief.trim(),
    includeResult, includeFiles, includeTests,
  };
  try {
    const id = checkpointId
      ? await api.resumeCheckpoint({ checkpointId, ...(continuous ? {} : { providerId }), ...options })
      : await api.continueRun({ sourceRunId: runId, providerId, ...options });
    closeContinuation();
    if (continuous) {
      await loadWorkflowRuns();
      showWorkflowRun(id);
    } else {
      workspace.chatId = id;
      chatsChanged();
    }
  } catch (error) {
    continuation.message = messageOf(error, "Could not continue the run.");
  } finally {
    continuation.starting = false;
    appSignal.changed();
  }
}

// Recoverable checkpoints.

export const checkpoints = { list: [] as Checkpoint[], status: "" };

function setCheckpointStatus(status: string) {
  checkpoints.status = status;
  appSignal.changed();
}

export async function refreshCheckpoints() {
  checkpoints.list = await api.listCheckpoints().catch(() => []);
  appSignal.changed();
}

export async function exportCheckpoint(id: string, format: "handoff" | "json") {
  const json = format === "json";
  setCheckpointStatus(json ? "Preparing the checkpoint file…" : "Preparing the handoff…");
  try {
    const saved = await (json ? api.exportCheckpointJson(id) : api.exportCheckpoint(id));
    setCheckpointStatus(!saved ? "Export canceled." : json ? "Checkpoint exported." : "Handoff exported.");
  } catch (error) {
    setCheckpointStatus(messageOf(error, `Could not export the ${json ? "checkpoint" : "handoff"}.`));
  }
}

export async function importCheckpoint() {
  try {
    const imported = await api.importCheckpoint();
    if (!imported) {
      setCheckpointStatus("Import canceled.");
      return;
    }
    await refreshCheckpoints();
    setCheckpointStatus(`Imported ${imported.task.split("\n")[0]?.trim() || "a checkpoint"}.`);
  } catch (error) {
    setCheckpointStatus(messageOf(error, "Could not import the checkpoint."));
  }
}

/** A checkpoint can only be resumed where its worktree still exists for this app. */
export function isWorktreeLocal(id: string | undefined) {
  if (!id) return false;
  return freebuff.worktrees.some((record) => record.id === id && record.state !== "applied" && record.state !== "discarded") ||
    [...app.runs.values()].some((run) => run.worktree?.id === id);
}
