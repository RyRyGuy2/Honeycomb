import { useEffect, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import type { Checkpoint } from "../../shared/checkpoints.js";
import type { Run, WorkflowRun } from "../../shared/contracts.js";
import { isCliProvider } from "../../shared/editing.js";
import { commitLabel, number, statusLabels, usageRows, workflowStatusLabels } from "../labels.js";
import { checkpoints, exportCheckpoint, importCheckpoint, isWorktreeLocal, resumeCheckpoint } from "../reviews.js";
import { leftColumnsWidth } from "../layout.js";
import { appSignal } from "../state.js";
import { chatTurns, isRunActive, selectedChatWorkflow, workspace } from "../workspace.js";
import { latestWorkflowTurn } from "../workflows.js";
import { WorkflowHistory } from "./ChatSidebar.js";
import { Composer } from "./Composer.js";
import { Facts, StatusDot, WorkflowBadge } from "./Feed.js";
import { GettingStarted } from "./GettingStarted.js";
import { Thread } from "./Thread.js";

function RunDetails({ run }: { run: Run }) {
  const totals = usageRows(run.usage);
  const minutes = (run.timeoutMs ?? 300_000) / 60_000;
  const details: Array<[string, string]> = [
    ...(run.folder ? [["Project", run.folder.name], ["Workflow", "Solo"]] as Array<[string, string]> : []),
    ...(isCliProvider(run.providerId) ? [["Time limit", `${number.format(minutes)} ${minutes === 1 ? "minute" : "minutes"}`]] as Array<[string, string]> : []),
    ...(run.worktree ? [
      ["Branch", run.worktree.branch], ["Base commit", commitLabel(run.worktree.baseCommit)], ["Worktree", run.worktree.path],
    ] as Array<[string, string]> : []),
  ];
  return (
    <>
      <div className="detail-top">
        <h3>{run.providerName}</h3>
        <span className="run-state"><StatusDot status={run.status} />{statusLabels[run.status]}</span>
      </div>
      {details.length > 0 && <Facts items={details} />}
      <section className="run-usage">
        <h3>Usage</h3>
        {totals.length ? <Facts items={totals} />
          : <p className="empty-details">{isRunActive(run) ? "Waiting for usage data." : "The provider reported no usage."}</p>}
      </section>
    </>
  );
}

function WorkflowDetails({ run }: { run: WorkflowRun }) {
  const totals = usageRows(run.usage);
  return (
    <>
      <div className="detail-top">
        <h3>{run.workflowName}</h3>
        <WorkflowBadge status={run.status}>{workflowStatusLabels[run.status]}</WorkflowBadge>
      </div>
      <Facts items={[
        ["Project", run.folder?.name ?? "Chat only"], ["Started", new Date(run.startedAt).toLocaleString()],
        ...(run.worktree ? [["Worktree", run.worktree.path] as const] : []),
      ]} />
      {totals.length > 0 && <><h3>Workflow usage</h3><Facts items={totals} /></>}
    </>
  );
}

function CheckpointItem({ checkpoint }: { checkpoint: Checkpoint }) {
  const { id, worktree } = checkpoint;
  const local = isWorktreeLocal(worktree?.id);
  const place = worktree ? `${worktree.state}${local ? "" : " · not on this machine"}` : "no worktree";
  const resumable = worktree?.state !== "applied" && worktree?.state !== "discarded" && (local || Boolean(checkpoint.continuous && !worktree));
  return (
    <div className="checkpoint-item">
      <p className="checkpoint-task">{checkpoint.task.split("\n")[0]?.trim() || "Untitled task"}</p>
      <p className="diff-meta">
        {`${checkpoint.providerName ?? "Unknown"} · ${checkpoint.status} · ${place} · ${checkpoint.changedFiles.length} changed`}
      </p>
      {checkpoint.quotaRisk && <p className="diff-note">{checkpoint.quotaRisk.message}</p>}
      <div className="diff-actions">
        <button type="button" className="button button-small" disabled={!resumable} onClick={() => resumeCheckpoint(checkpoint)}>Resume checkpoint</button>
        <button type="button" className="button button-small" onClick={() => void exportCheckpoint(id, "handoff")}>Export handoff (.md)</button>
        <button type="button" className="button button-small" onClick={() => void exportCheckpoint(id, "json")}>Export checkpoint (.json)</button>
      </div>
    </div>
  );
}

function CheckpointHistory() {
  return (
    <section id="checkpoint-history" className="sidebar-section" aria-labelledby="checkpoint-history-title">
      <div className="checkpoint-heading">
        <h3 id="checkpoint-history-title">Recoverable checkpoints</h3>
        <button type="button" id="import-checkpoint" className="button button-small" onClick={() => void importCheckpoint()}>Import checkpoint…</button>
      </div>
      <div id="checkpoint-list" className="run-list">
        {checkpoints.list.length ? checkpoints.list.slice(0, 4).map((checkpoint) => <CheckpointItem key={checkpoint.id} checkpoint={checkpoint} />)
          : <p className="diff-meta">No checkpoints yet. Import one to pick up work from another install.</p>}
      </div>
      <p id="checkpoint-status" className="diff-note" role="status">{checkpoints.status}</p>
    </section>
  );
}

interface PanelWidth { width: number; minimum: number; maximum: number }

/** Keeps the panel usable without squeezing the conversation next to it. */
function limitWidth(width: number): PanelWidth {
  const style = getComputedStyle(document.body);
  const size = (name: string, fallback: number) => parseFloat(style.getPropertyValue(name)) || fallback;
  const freebuff = document.body.classList.contains("has-freebuff") ? size("--freebuff-panel-width", 480) : 0;
  const maximum = Math.max(200, window.innerWidth - leftColumnsWidth() - freebuff - 260);
  return { width: Math.round(Math.max(200, Math.min(maximum, width))), minimum: 200, maximum: Math.round(maximum) };
}

function DetailsResizeHandle() {
  const [size, setSize] = useState<PanelWidth>();
  const resize = (width: number) => setSize(limitWidth(width));
  const currentWidth = () => size?.width ?? (document.querySelector<HTMLElement>("#chats .details")?.offsetWidth || 232);
  useEffect(() => {
    if (size) document.body.style.setProperty("--details-panel-width", `${size.width}px`);
  }, [size]);
  useEffect(() => {
    const refit = () => setSize((current) => current && limitWidth(current.width));
    window.addEventListener("resize", refit);
    return () => window.removeEventListener("resize", refit);
  }, []);

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const startX = event.clientX;
    const startWidth = currentWidth();
    const drag = new AbortController();
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add("resizing-details");
    handle.addEventListener("pointermove", (move: globalThis.PointerEvent) => resize(startWidth + startX - move.clientX), { signal: drag.signal });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
      handle.addEventListener(type, () => {
        drag.abort();
        document.body.classList.remove("resizing-details");
      }, { signal: drag.signal });
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    resize(event.key === "Home" ? 0 : event.key === "End" ? window.innerWidth : currentWidth() + (event.key === "ArrowLeft" ? 24 : -24));
  }

  return (
    <div id="details-resize-handle" className="details-resize-handle" role="separator" aria-orientation="vertical" aria-label="Resize Latest turn panel"
      aria-valuemin={size?.minimum ?? 200} aria-valuemax={size?.maximum} aria-valuenow={size?.width ?? 232}
      aria-valuetext={size && `${size.width} pixels`} tabIndex={0} title="Drag to resize · Arrow keys to adjust"
      onPointerDown={startDrag} onKeyDown={onKeyDown} />
  );
}

export function ChatsView() {
  appSignal.use();
  const { mode, chatId, workflowRunId, view } = workspace;
  const workflow = selectedChatWorkflow();
  const selected = Boolean(chatId || workflowRunId);
  const run = workflow ? latestWorkflowTurn(workflow) : chatTurns().at(-1);
  const className = ["workspace", mode === "chat" && "chat-only", workflow && "workflow-chat", selected && "details-visible"].filter(Boolean).join(" ");
  return (
    <main id="chats" className={className} hidden={view !== "chats"}>
      <section className="chat-pane" aria-labelledby="chat-title">
        <Thread />
        <Composer />
        <GettingStarted />
      </section>
      <DetailsResizeHandle />
      <aside className="details" aria-labelledby="details-title" hidden={!selected}>
        <h2 id="details-title">Latest turn</h2>
        <div id="run-details">
          {selected && (run ? <RunDetails run={run} /> : workflow ? <WorkflowDetails run={workflow} />
            : <p className="empty-details">This chat has no turns yet.</p>)}
        </div>
        <WorkflowHistory />
        <CheckpointHistory />
      </aside>
    </main>
  );
}
