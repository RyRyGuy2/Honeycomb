import { memo, useLayoutEffect, useRef } from "react";
import type { Run, WorkflowRun } from "../../shared/contracts.js";
import { workflowAttempts } from "../../shared/workflows.js";
import { freebuff, freebuffChatWorktree, projectFreebuffWorktrees } from "../freebuff.js";
import { effortLabel, orchestratorLabel, providerNames, workflowAgentAccess, workflowAgentLabel, workflowStatusLabels, workflowStepLabels } from "../labels.js";
import { ContinuousSummary, SmartControls } from "../smart/SmartControls.js";
import { app, appSignal } from "../state.js";
import { activeRun, chatTurns, isRunActive, selectedChatWorkflow, workspace } from "../workspace.js";
import { isWaitingForFreebuff, isWorkflowInProgress, showRunGraph, workflowWorktreeRun, workflowsBusy } from "../workflows.js";
import {
  AgentReply, FeedEntry, FreebuffMessages, OrchestratorNotices, RunActivity, RunChanges, RunTests, WorkflowStatusIcon,
} from "./Feed.js";
import { FreebuffCards } from "./FreebuffCards.js";
import { WorkflowChatStep, WorkflowMessages, waitingControls } from "./WorkflowParts.js";

/** One turn of a chat. `busy` is only there to redraw the worktree buttons while one is being changed. */
const Turn = memo(function Turn({ run, index, reviewable }: { run: Run; index: number; reviewable: boolean; busy: boolean }) {
  return (
    <section className="conversation-turn" aria-label={`Turn ${index + 1}`} data-run-id={run.id}>
      {run.freebuffContext && <FreebuffMessages context={run.freebuffContext} />}
      <FeedEntry author="You" text={run.prompt} />
      {run.continuedFrom && (
        <p className="diff-note">{`Continued from ${run.continuedFrom.providerName} in ${run.worktree?.branch ?? "the shared worktree"}.`}</p>
      )}
      {run.events.map((event, position) => event.type === "message" && <AgentReply key={position} author={run.providerName} text={event.text} />)}
      <RunTests run={run} />
      <RunChanges run={run} latest={reviewable} continuation={reviewable ? run : undefined} />
      <RunActivity run={run} />
    </section>
  );
});

function ChatFeed({ hidden }: { hidden: boolean }) {
  const turns = chatTurns();
  const worktree = freebuffChatWorktree();
  const review = worktree && freebuff.reviews.get(worktree.id);
  const exchanges = review?.available ? review.savedExchanges : [];
  const latestTurns = new Map(turns.flatMap((turn) => turn.worktree ? [[turn.worktree.id, turn.id]] : []));
  return (
    <div id="feed" className="feed" hidden={hidden || (!turns.length && !exchanges.length)}>
      {exchanges.length ? exchanges.map((exchange, index) => (
        <section key={index} className="conversation-turn" aria-label={`Freebuff turn ${index + 1}`}><FreebuffMessages context={exchange} /></section>
      )) : turns.map((run, index) => {
        const reviewable = Boolean(run.worktree) && latestTurns.get(run.worktree!.id) === run.id && !isRunActive(run);
        return <Turn key={run.id} run={run} index={index} reviewable={reviewable} busy={reviewable && freebuff.busy} />;
      })}
    </div>
  );
}

function Welcome({ hidden }: { hidden: boolean }) {
  return (
    <div id="welcome" className="welcome" hidden={hidden}>
      <h2 id="welcome-title">Ready when you are.</h2>
    </div>
  );
}

function WorkflowOutline({ run }: { run: WorkflowRun }) {
  const { smart } = run;
  return (
    <>
      <h3>Workflow outline</h3>
      <p className="history-meta">{run.folder?.name ?? "Chat-only · no project access"}</p>
      {smart?.orchestrator && <p className="history-meta">{`Orchestrator: ${orchestratorLabel(smart.orchestrator)}`}</p>}
      <ContinuousSummary run={run} />
      <ol className="chat-workflow-steps">
        {run.definition.steps.map((step, index) => {
          const state = run.steps[index]?.status ?? "pending";
          const access = step.kind === "agent" ? workflowAgentAccess(step) : step.judgeStepId ? "Automatic review" : "Human review";
          const route = smart && step.kind === "agent" ? ` · ${workflowAgentLabel(step)}${step.effort ? ` · ${effortLabel(step.effort)}` : ""}` : "";
          const status = state === "waiting" && isWaitingForFreebuff(run) ? "Waiting for Freebuff" : workflowStepLabels[state];
          const reason = smart?.selection[step.id]?.reason;
          return (
            <li key={step.id} aria-current={isWorkflowInProgress(run) && index === run.currentIndex ? "step" : undefined}>
              <WorkflowStatusIcon status={state} />
              <div>
                <span className="workflow-step-title">{step.title}</span>
                <span className="workflow-step-meta">{`${status} · ${access}${route}`}</span>
                {reason && <span className="workflow-step-meta">{reason}</span>}
              </div>
            </li>
          );
        })}
      </ol>
      <button type="button" className="button button-small" onClick={() => showRunGraph(run.id)}>View graph</button>
    </>
  );
}

/** The end of a workflow's chat: its answer, what it is waiting for, or why it stopped. */
function WorkflowOutcome({ run, replies }: { run: WorkflowRun; replies: ReadonlySet<string> }) {
  const { smart, status } = run;
  if (smart?.reply && status === "completed") {
    if (replies.has(smart.reply.trim())) return null;
    return <AgentReply author={smart.replyFrom ? providerNames[smart.replyFrom] : "Smart"} text={smart.reply} />;
  }
  if (smart && status === "waiting") return <SmartControls run={run} busy={Boolean(activeRun()) || workflowsBusy()} />;
  if (status === "completed") {
    return (
      <>
        {!replies.size && <p className="workflow-note">The workflow finished without a final reply.</p>}
        {!smart && <p className="workflow-note">Continue this workflow by describing the next step below.</p>}
      </>
    );
  }
  const controls = waitingControls(run);
  if (controls) return controls;
  const selecting = smart && status === "running" && !run.definition.steps[run.currentIndex];
  return (
    <>
      <p className={run.error ? "workflow-error" : "workflow-note"} role="status">
        {run.error ?? (selecting ? "Selecting the next step…" : workflowStatusLabels[status])}
      </p>
      {!isWorkflowInProgress(run) && !smart && (
        <p className="workflow-note">This workflow has ended. Describe the next step below to continue in the same project.</p>
      )}
    </>
  );
}

function WorkflowFeed({ run }: { run: WorkflowRun }) {
  const replies = new Set<string>();
  const attempts = workflowAttempts(run).flatMap((state, index) => {
    const step = run.definition.steps.find((entry) => entry.id === state.stepId);
    if (!step) return [];
    if (step.kind === "gate") {
      if (!state.feedback && !state.detail) return [];
      return [(
        <section key={index} className="workflow-chat-step">
          <h2>{step.title}</h2>
          {state.detail && <p className="workflow-note">{state.detail}</p>}
          {state.feedback && <FeedEntry author="Review feedback" text={state.feedback} />}
        </section>
      )];
    }
    if (!state.startedAt && !state.runId && !state.freebuffReply && !state.detail) return [];
    const agentRun = state.runId ? app.runs.get(state.runId) : undefined;
    const messages = agentRun?.events.flatMap((event) => event.type === "message" && event.text.trim() ? [event.text] : []) ?? [];
    if (messages.length) replies.add(messages.join("\n\n").trim());
    if (state.freebuffReply) replies.add(state.freebuffReply.trim());
    return [<WorkflowChatStep key={index} step={step} state={state} run={agentRun} />];
  });
  return (
    <section className="conversation-turn">
      {run.goal && <FeedEntry author="You" text={run.goal} />}
      {run.smart?.messages?.map((message, index) => <FeedEntry key={index} author="You" text={message.text} />)}
      <OrchestratorNotices run={run} />
      {attempts}
      {isWorkflowInProgress(run) && <WorkflowMessages />}
      <WorkflowOutcome run={run} replies={replies} />
      {run.worktree && !isWorkflowInProgress(run) && (
        <details className="tool-activity">
          <summary>Review worktree changes</summary>
          <RunChanges run={workflowWorktreeRun(run)} latest />
        </details>
      )}
    </section>
  );
}

/** The open conversation. It follows new text while the reader is at the end, and opens other chats at the end. */
export function Thread() {
  appSignal.use();
  const scroller = useRef<HTMLDivElement>(null);
  const shown = useRef<string>(undefined);
  const workflow = selectedChatWorkflow();
  const worktree = freebuffChatWorktree();
  const id = workflow ? `workflow:${workflow.id}` : worktree ? `freebuff:${worktree.id}` : workspace.chatId;
  // Measured before this render reaches the page, so growing content does not count as scrolling away.
  const node = scroller.current;
  const atEnd = node !== null && node.clientHeight > 0 && node.scrollHeight - node.scrollTop - node.clientHeight < 55;
  useLayoutEffect(() => {
    const current = scroller.current;
    if (current && (atEnd || shown.current !== id)) current.scrollTop = current.scrollHeight;
    shown.current = id;
  });
  const hasHandoff = projectFreebuffWorktrees().length > 0;
  return (
    <div id="thread" ref={scroller} className="thread">
      <details key={workflow?.id} id="chat-workflow-details" className="chat-workflow-details" hidden={!workflow}>
        <summary>Workflow details</summary>
        <section id="chat-workflow-outline" className="chat-workflow-outline" aria-label="Workflow outline" hidden={!workflow}>
          {workflow && <WorkflowOutline run={workflow} />}
        </section>
      </details>
      <Welcome hidden={Boolean(workflow || workspace.chatId || hasHandoff)} />
      <ChatFeed hidden={Boolean(workflow)} />
      <FreebuffCards hidden={Boolean(workflow)} />
      <div id="chat-workflow-feed" className="feed" data-workflow-id={workflow?.id} hidden={!workflow}>
        {workflow && <WorkflowFeed key={workflow.id} run={workflow} />}
      </div>
    </div>
  );
}
