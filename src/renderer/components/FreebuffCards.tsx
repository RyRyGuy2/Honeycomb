import { useState } from "react";
import type { WorktreeRecord } from "../../shared/contracts.js";
import { composerControls, promptSignal } from "../composer.js";
import { freebuff, freebuffAction, freebuffChatWorktree, matchesHandoff, projectFreebuffWorktrees } from "../freebuff.js";
import type { FreebuffAction } from "../freebuff.js";
import { countLabel } from "../labels.js";
import { handoffProvider } from "../providers.js";
import { ApplyButton, DiffFiles, WorktreeHeading, WorktreeLocation } from "./Feed.js";

function Action({ action, id, children }: { action: FreebuffAction; id: string; children: string }) {
  return (
    <button type="button" className="button button-small" disabled={freebuff.busy} onClick={() => void freebuffAction(action, id)}>{children}</button>
  );
}

function FreshButton({ name }: { name: string }) {
  promptSignal.use();
  return (
    <button type="button" className="button button-small" data-freebuff-fresh="" disabled={composerControls().freshDisabled}
      title={`Use the current draft to start a separate ${name} worktree.`} onClick={() => void freebuffAction("fresh")}>Start new worktree</button>
  );
}

function FreebuffCard({ record, latest }: { record: WorktreeRecord; latest: boolean }) {
  const { id, state } = record;
  const review = freebuff.reviews.get(id);
  const available = review?.available ? review : undefined;
  const unavailable = review?.available === false;
  const diff = available?.diff;
  const count = diff?.files.length ?? 0;
  const freecode = record.handoff === "freecode";
  const name = freecode ? "Freecode" : "Freebuff";
  const error = unavailable ? "This folder is no longer registered as a Git worktree." : freebuff.errors.get(id);
  const notice = freebuff.notices.get(id);
  const hasReply = Boolean(available?.savedExchanges.length);
  return (
    <section className="diff-review">
      <WorktreeHeading title={count ? `${name} · ${countLabel(count, "changed file")}` : `${name} worktree`} worktree={record} />
      {diff && count ? <DiffFiles diff={diff} open={false} />
        : !error && <p className="diff-empty">{diff ? "No code changes yet." : "Waiting for the first worktree check."}</p>}
      {error && <p className="diff-note" role="status">{error}</p>}
      {notice && !unavailable && <p className="diff-note" role="status">{notice}</p>}
      <div className="diff-actions">
        {unavailable ? <Action action="replace" id={id}>Create replacement</Action> : (
          <>
            <Action action="review" id={id}>Refresh changes</Action>
            {state !== "applied" && <ApplyButton id={id} />}
            {hasReply ? (
              <>
                {freebuffChatWorktree()?.id !== id && <Action action="view" id={id}>View chat</Action>}
                <Action action="use-reply" id={id}>Use reply</Action>
              </>
            ) : available?.transcriptReady ? <Action action="import" id={id}>Use transcript</Action>
              // Freecode keeps no history or export Honeycomb can read; its changes are reviewed from the diff.
              : !freecode && <Action action="export" id={id}>Copy export command</Action>}
          </>
        )}
      </div>
      <details className="freebuff-options">
        <summary>Worktree options</summary>
        <WorktreeLocation worktree={record} />
        <div className="diff-actions">
          {!unavailable && (
            <>
              {hasReply && available?.transcriptReady && <Action action="import" id={id}>Use exported transcript</Action>}
              {hasReply ? <Action action="export" id={id}>Copy export command</Action>
                : available?.transcriptReady && <Action action="export" id={id}>Copy new export command</Action>}
              {state !== "applied" && <Action action="open" id={id}>{`Resume in ${name}`}</Action>}
              {state === "active" && <Action action="keep" id={id}>Keep worktree</Action>}
            </>
          )}
          {latest && handoffProvider() && matchesHandoff(record) && <FreshButton name={name} />}
          <Action action="discard" id={id}>Discard worktree</Action>
        </div>
      </details>
    </section>
  );
}

let olderOpen = false;

/** The project's Freebuff and Freecode worktrees, newest first. */
export function FreebuffCards({ hidden }: { hidden: boolean }) {
  const [latest, ...older] = projectFreebuffWorktrees();
  const [archiveOpen] = useState(() => olderOpen);
  return (
    <div id="freebuff-handoffs" className="feed" hidden={hidden || !latest}>
      {latest && <FreebuffCard key={latest.id} record={latest} latest />}
      {older.length > 0 && (
        <details className="freebuff-archive" open={archiveOpen} onToggle={(event) => { olderOpen = event.currentTarget.open; }}>
          <summary>{countLabel(older.length, "earlier Freebuff worktree")}</summary>
          {older.map((record) => <FreebuffCard key={record.id} record={record} latest={false} />)}
        </details>
      )}
    </div>
  );
}
