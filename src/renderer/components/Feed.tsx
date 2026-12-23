import { memo, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type {
  ConnectorStatus, FreebuffContext, Run, RunStatus, RunWorktree, WorkflowRun, WorkflowRunStatus, WorkflowStepStatus,
} from "../../shared/contracts.js";
import type { GraphExecution } from "../../shared/agent-graph.js";
import { cleanJunieOutput } from "../../shared/junie-output.js";
import { freebuff, worktreeAction } from "../freebuff.js";
import { commitLabel, contextLabel, countLabel, diffLabels, orchestratorLabel, statusLabels, worktreeLabels } from "../labels.js";
import { renderMarkdown, renderReply } from "../markdown.js";
import { continueRun, openApplyReview } from "../reviews.js";
import { api } from "../state.js";
import { showError } from "../workspace.js";

export function StatusDot({ status }: { status: ConnectorStatus | RunStatus }) {
  return <span className="status-dot" aria-hidden="true" data-status={status} />;
}

/** Rendered Markdown, from an agent unless it is a `file`. Web links open in the browser, and no other link does anything. */
export const Markdown = memo(function Markdown({ text, id, file = false, onError = showError }: {
  text: string; id?: string; file?: boolean; onError?: (error: unknown) => void;
}) {
  const html = useMemo(() => ({ __html: file ? renderMarkdown(text) : renderReply(text) }), [text, file]);
  return (
    <div id={id} className="markdown" dangerouslySetInnerHTML={html} onClick={(event) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link) return;
      event.preventDefault();
      if (/^https?:$/.test(link.protocol)) void api.openReplyLink(link.href).catch(onError);
    }} />
  );
});

export function FeedEntry({ author, text }: { author: string; text: string }) {
  const own = author === "You";
  return <article className={`feed-entry user${own ? " own" : ""}`}><h2 className={own ? "visually-hidden" : undefined}>{author}</h2><p>{text}</p></article>;
}

export function AgentReply({ author, text }: { author: string; text: string }) {
  return (
    <article className="agent-reply">
      <h2 className="visually-hidden">{author}</h2>
      <Markdown text={author === "Junie CLI" ? cleanJunieOutput(text) : text} />
    </article>
  );
}

export function FreebuffMessages({ context }: { context: FreebuffContext }) {
  const transcript = "transcript" in context;
  return (
    <>
      {!transcript && context.prompt && <FeedEntry author="You · Freebuff" text={context.prompt} />}
      <article className="agent-reply freebuff-message">
        <h2>{transcript ? "Freebuff transcript" : "Freebuff"}</h2>
        <Markdown text={transcript ? context.transcript : context.reply} />
      </article>
    </>
  );
}

export function Facts({ items }: { items: ReadonlyArray<readonly [label: string, value: string]> }) {
  return (
    <dl className="run-facts">
      {items.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
  );
}

export function WorkflowBadge({ status, children }: { status: WorkflowRunStatus | WorkflowStepStatus | GraphExecution["status"]; children: ReactNode }) {
  return (
    <span className="workflow-status" data-status={status}>
      <span className="status-dot" data-status={status} />
      {children}
    </span>
  );
}

const statusGlyphs = {
  pending: "○", running: "", waiting: "◷", stopping: "", completed: "✓",
  failed: "!", cancelled: "×", interrupted: "×", skipped: "–",
} satisfies Record<WorkflowRunStatus | WorkflowStepStatus, string>;

export function WorkflowStatusIcon({ status }: { status: WorkflowRunStatus | WorkflowStepStatus }) {
  const glyph = statusGlyphs[status];
  return <span className={glyph ? "workflow-status-icon" : "workflow-status-icon loading-icon"} data-status={status} aria-hidden="true">{glyph}</span>;
}

export function OrchestratorNotices({ run }: { run: WorkflowRun }) {
  return run.smart?.orchestratorSwitches?.map(({ from, to }, index) => (
    <p key={index} className="workflow-note">
      {`${orchestratorLabel(from)} reached its usage limit. Continuing with ${orchestratorLabel(to)}.`}
    </p>
  ));
}

/** Runs whose activity the user opened, so it is still open when they come back. */
const openActivity = new Set<string>();

export const RunActivity = memo(function RunActivity({ run }: { run: Run }) {
  const [open] = useState(() => openActivity.has(run.id));
  const count = (type: Run["events"][number]["type"]) => run.events.filter((event) => event.type === type).length;
  const highlights = [
    statusLabels[run.status],
    ...([["tool_call", "tool call"], ["test_result", "test result"], ["error", "error"]] as const)
      .flatMap(([type, label]) => count(type) ? [countLabel(count(type), label)] : []),
  ];
  return (
    <details className="tool-activity" open={open} onToggle={(event) => {
      if (event.currentTarget.open) openActivity.add(run.id);
      else openActivity.delete(run.id);
    }}>
      <summary>Activity<span className="tool-count">{highlights.join(" · ")}</span></summary>
      <ol>
        {run.context && <li>{`Conversation context · ${contextLabel(run.context)}`}</li>}
        {run.events.map((event, index) => event.type !== "message" && event.type !== "usage" && (
          <li key={index} className={event.type === "error" ? "activity-error" : undefined}>
            <time className="activity-time" dateTime={event.at}>
              {new Date(event.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })}
            </time>
            {event.text}
          </li>
        ))}
      </ol>
    </details>
  );
});

export function RunTests({ run }: { run: Run }) {
  const results = run.events.filter((event) => event.type === "test_result");
  if (!results.length) return null;
  return (
    <section className="test-results">
      <h3>Test results</h3>
      <ul>
        {results.map((result, index) => (
          <li key={index} className={result.passed ? "test-pass" : "test-fail"} data-passed={result.passed}>{result.text}</li>
        ))}
      </ul>
    </section>
  );
}

const DiffPatch = memo(function DiffPatch({ patch }: { patch: string }) {
  if (!patch.trim()) return <pre className="diff-patch"><span className="diff-meta">No recorded lines for this file.</span></pre>;
  return (
    <pre className="diff-patch">
      {patch.split("\n").map((line, index) => {
        const className = /^(diff --git|index |--- |\+\+\+ |@@|new file|deleted file|similarity |rename )/.test(line) ? "diff-meta"
          : line.startsWith("+") ? "diff-add" : line.startsWith("-") ? "diff-remove" : undefined;
        return <span key={index} className={className}>{line + "\n"}</span>;
      })}
    </pre>
  );
});

export function DiffFiles({ diff, open }: { diff: NonNullable<Run["diff"]>; open: boolean }) {
  return (
    <>
      <div className="diff-files">
        {diff.files.map((file) => (
          <details key={file.path} className="diff-file" open={open}>
            <summary><span className="diff-status">{diffLabels[file.status]}</span><span className="diff-name">{file.path}</span></summary>
            <DiffPatch patch={file.patch} />
            {file.truncated && <p className="diff-note">This diff was shortened.</p>}
          </details>
        ))}
      </div>
      {diff.truncated && <p className="diff-note">Some diffs were shortened. Open the worktree for the full change.</p>}
    </>
  );
}

export function WorktreeHeading({ title, worktree }: { title: string; worktree: RunWorktree }) {
  return (
    <div className="diff-head">
      <h3>{title}</h3>
      <span className="diff-state" data-state={worktree.state}>{worktreeLabels[worktree.state]}</span>
    </div>
  );
}

export function WorktreeLocation({ worktree }: { worktree: RunWorktree }) {
  return (
    <>
      <p className="diff-meta">{`${worktree.branch} · from ${commitLabel(worktree.baseCommit)}`}</p>
      <p className="diff-path" title={worktree.path}>{worktree.path}</p>
    </>
  );
}

export function ApplyButton({ id }: { id: string }) {
  return <button type="button" className="button button-small" onClick={() => openApplyReview(id)}>Review and apply…</button>;
}

/** A worktree's changes. `latest` offers its actions; `continuation` is the run another connector could take over. */
export function RunChanges({ run, latest, continuation }: { run: Pick<Run, "worktree" | "diff">; latest: boolean; continuation?: Run }) {
  const { worktree, diff } = run;
  if (!worktree) return null;
  const { id, state } = worktree;
  const canContinue = continuation && continuation.worktree?.id === id && (state === "active" || state === "kept") &&
    continuation.status !== "running" && continuation.status !== "stopping";
  return (
    <section className="diff-review">
      <WorktreeHeading title="Changes in worktree" worktree={worktree} />
      <WorktreeLocation worktree={worktree} />
      {!diff ? <p className="diff-empty">Changed files appear here when the run finishes.</p>
        : !diff.files.length ? <p className="diff-empty">No file changes were recorded in the worktree.</p>
          : <DiffFiles diff={diff} open />}
      {latest && state !== "discarded" && (
        <div className="diff-actions">
          {canContinue && <button type="button" className="button button-small" onClick={() => continueRun(continuation)}>Continue with…</button>}
          {state !== "applied" && <ApplyButton id={id} />}
          {state === "active" && (
            <button type="button" className="button button-small" data-worktree="keep" data-worktree-id={id} disabled={freebuff.busy}
              onClick={() => void worktreeAction("keep", id)}>Keep worktree</button>
          )}
          <button type="button" className="button button-small" data-worktree="discard" data-worktree-id={id} disabled={freebuff.busy}
            onClick={() => void worktreeAction("discard", id)}>Discard worktree</button>
        </div>
      )}
    </section>
  );
}

function sinceLabel(at: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (seconds < 5) return "Last update just now";
  return `Last update ${seconds < 60 ? countLabel(seconds, "second") : countLabel(Math.floor(seconds / 60), "minute")} ago`;
}

export function ActivityClock({ at }: { at: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick((count) => count + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const date = new Date(at);
  return (
    <time className="workflow-step-meta" dateTime={date.toISOString()} data-workflow-activity="" title={date.toLocaleTimeString()}>{sinceLabel(at)}</time>
  );
}
