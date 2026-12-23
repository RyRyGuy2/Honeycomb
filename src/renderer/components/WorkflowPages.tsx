import { useState } from "react";
import type { Run, SavedWorkflow, WorkflowRun } from "../../shared/contracts.js";
import { workflowAttempts, workflowRequiresProject } from "../../shared/workflows.js";
import { effortLabel, orchestratorLabel, providerNames, usageRows, workflowAgentLabel, workflowStatusLabels, workflowStepLabels } from "../labels.js";
import { SmartControls } from "../smart/SmartControls.js";
import { api, app } from "../state.js";
import { activeRun, workspace } from "../workspace.js";
import {
  editWorkflow, isWaitingForFreebuff, isWorkflowInProgress, openRunGraph, openWorkflow, openWorkflowGraph, openWorkflowRun, removeWorkflow,
  startWorkflow, stopWorkflowRun, workflowState, workflowWorktreeRun, workflowsBusy,
} from "../workflows.js";
import { AgentReply, Facts, FeedEntry, OrchestratorNotices, RunActivity, RunChanges, WorkflowBadge } from "./Feed.js";
import { WorkflowMessages, waitingControls } from "./WorkflowParts.js";

function runStatus(run: WorkflowRun) {
  return isWaitingForFreebuff(run) ? "Waiting for Freebuff" : workflowStatusLabels[run.status];
}

function WorkflowCommand({ workflow }: { workflow: SavedWorkflow }) {
  const [copied, setCopied] = useState<boolean>();
  return (
    <p className="workflow-note">
      {"Run from Chats with "}
      <code>{`/workflow ${workflow.id} <prompt>`}</code>
      <button type="button" className="workflow-command-copy" aria-label="Copy workflow command" data-copied={copied}
        onClick={() => void api.copyWorkflowCommand(workflow.id).then(() => setCopied(true), () => setCopied(false))} />
      <span className="visually-hidden" role="status">
        {copied === undefined ? "" : copied ? "Workflow command copied." : "Could not copy the workflow command."}
      </span>
    </p>
  );
}

function RunHistory({ workflowId }: { workflowId: string }) {
  const runs = [...app.workflowRuns.values()].filter((run) => run.workflowId === workflowId).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  if (!runs.length) return null;
  return (
    <section className="workflow-history">
      <h2>Runs</h2>
      <div className="workflow-history-list">
        {runs.slice(0, 10).map((run) => (
          <button key={run.id} type="button" className="sidebar-item workflow-history-run" onClick={() => openWorkflowRun(run.id)}>
            <WorkflowBadge status={run.status}>{runStatus(run)}</WorkflowBadge>
            <span className="workflow-step-meta">
              {`${new Date(run.startedAt).toLocaleString()} · step ${Math.min(run.currentIndex + 1, run.steps.length)} of ${run.steps.length}`}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

export function WorkflowDetail({ workflow }: { workflow: SavedWorkflow }) {
  const { busy, confirmDelete } = workflowState;
  const needsProject = workflowRequiresProject(workflow);
  const project = workspace.mode === "code" ? workspace.folder : undefined;
  return (
    <>
      <div className="library-header">
        <h1 tabIndex={-1}>{workflow.name}</h1>
        <p>{workflow.description || "A linear workflow of agent steps and review gates."}</p>
      </div>
      <ol className="workflow-steps">
        {workflow.steps.map((step) => (
          <li key={step.id} className="workflow-step-row">
            <span className="workflow-marker" />
            <span className="workflow-step-title">{step.title}</span>
            <span className="workflow-step-meta">
              {step.kind === "agent" ? `${workflowAgentLabel(step)}${step.edit ? " · edits in worktree" : ""}`
                : `${step.judgeStepId ? "Automatic review" : "Human review"} · feedback to ${workflow.steps.find((entry) => entry.id === step.feedbackStepId)?.title ?? "an earlier step"}`}
            </span>
          </li>
        ))}
      </ol>
      <WorkflowMessages />
      <div className="workflow-actions">
        <button type="button" className="button button-primary" data-action="run-workflow" disabled={busy || (needsProject && !project)}
          onClick={() => void startWorkflow(workflow)}>Run workflow</button>
        <button type="button" className="button" data-action="view-workflow-graph" onClick={() => openWorkflowGraph(workflow.id)}>View graph</button>
        <button type="button" className="button" data-action="edit-workflow" disabled={busy} onClick={() => editWorkflow(workflow)}>Edit</button>
        <button type="button" className="button" data-action="delete-workflow" disabled={busy} onClick={() => void removeWorkflow(workflow)}>
          {confirmDelete ? "Confirm delete" : "Delete"}
        </button>
      </div>
      <p className="workflow-note">
        {!needsProject ? "This workflow runs in Chat without a project."
          : project ? `Code steps run in ${project.name}.` : "Choose a project in Code to run this workflow’s Code steps."}
      </p>
      <WorkflowCommand key={workflow.id} workflow={workflow} />
      <RunHistory workflowId={workflow.id} />
    </>
  );
}

type StepRun = WorkflowRun["steps"][number];

function TimelineStep({ run, state }: { run: WorkflowRun; state: StepRun }) {
  const index = run.definition.steps.findIndex((step) => step.id === state.stepId);
  const step = run.definition.steps[index];
  if (!step) return null;
  const current = state === run.steps[run.currentIndex];
  const reason = run.smart?.selection[step.id]?.reason;
  const agentRun = state.runId ? app.runs.get(state.runId) : undefined;
  const totals = usageRows(agentRun?.usage ?? state.usage);
  const last = agentRun?.events.findLast((event) => event.type === "message" && Boolean(event.text));
  const waiting = state.status === "waiting";
  return (
    <li className="workflow-timeline-step" data-graph-step={step.id} tabIndex={-1} data-current={run.status !== "completed" && current ? "true" : undefined}>
      <div className="workflow-timeline-head">
        <WorkflowBadge status={state.status}>{waiting && isWaitingForFreebuff(run) ? "Waiting for Freebuff" : workflowStepLabels[state.status]}</WorkflowBadge>
        <h2>{step.title}</h2>
        <span className="workflow-step-index">{index + 1}</span>
      </div>
      <p className="workflow-step-meta">
        {step.kind === "agent"
          ? `${workflowAgentLabel(step)}${step.effort ? ` · ${effortLabel(step.effort)}` : ""} · ${step.edit ? "Edit in worktree" : step.mode === "chat" ? "Chat" : "Read-only"}`
          : `${step.judgeStepId ? "Automatic review" : "Human review"} · up to ${step.maxRevisions} ${step.maxRevisions === 1 ? "revision" : "revisions"}`}
      </p>
      {reason && <p className="workflow-note">{reason}</p>}
      {totals.length > 0 && <Facts items={totals} />}
      {state.detail && <p className="workflow-note">{state.detail}</p>}
      {state.feedback && <FeedEntry author="Review feedback" text={state.feedback} />}
      {state.freebuffReply && <AgentReply author="Freebuff" text={state.freebuffReply} />}
      {agentRun && (
        <>
          {last?.type === "message" && <AgentReply author={agentRun.providerName} text={last.text} />}
          <RunActivity run={agentRun} />
        </>
      )}
      {current && waiting && !run.smart && waitingControls(run)}
    </li>
  );
}

export function WorkflowRunPage({ run }: { run: WorkflowRun }) {
  const { smart } = run;
  const inProgress = isWorkflowInProgress(run);
  const totals = usageRows(run.usage);
  return (
    <>
      <div className="library-header">
        <h1 tabIndex={-1}>{run.workflowName}</h1>
        <p className="workflow-run-status">
          <WorkflowBadge status={run.status}>{runStatus(run)}</WorkflowBadge>
          <span className="workflow-step-meta">{`${run.folder?.name ?? "Chat"} · started ${new Date(run.startedAt).toLocaleTimeString()}`}</span>
        </p>
        {smart?.orchestrator && <p className="workflow-step-meta">{`Orchestrator: ${orchestratorLabel(smart.orchestrator)}`}</p>}
        {totals.length > 0 && <Facts items={totals} />}
      </div>
      {run.goal && <FeedEntry author="Workflow prompt" text={run.goal} />}
      <OrchestratorNotices run={run} />
      <WorkflowMessages />
      {run.error && !workflowState.error && <p className="workflow-note">{run.error}</p>}
      <div className="workflow-actions">
        <button type="button" className="button" data-action="view-run-graph" onClick={() => openRunGraph(run.id)}>View graph</button>
        {!smart && <button type="button" className="button" data-action="show-definition" onClick={() => openWorkflow(run.workflowId)}>Workflow</button>}
        {inProgress && (
          <button type="button" className="button" data-action="stop-workflow" disabled={workflowState.busy || run.status === "stopping"}
            onClick={() => void stopWorkflowRun(run)}>{run.status === "stopping" ? "Stopping…" : "Stop workflow"}</button>
        )}
      </div>
      <ol className="workflow-timeline">
        {workflowAttempts(run).map((state, index) => <TimelineStep key={index} run={run} state={state} />)}
      </ol>
      <SmartControls run={run} busy={Boolean(activeRun()) || workflowsBusy()} />
      {smart?.reply && <AgentReply author={smart.replyFrom ? providerNames[smart.replyFrom] : "Smart"} text={smart.reply} />}
      <RunChanges run={workflowWorktreeRun(run)} latest={!inProgress} />
    </>
  );
}

export function AttemptPage({ run, workflowRunId }: { run: Run; workflowRunId: string }) {
  return (
    <>
      <div className="library-header"><h1>{run.providerName}</h1><p>Recorded agent attempt</p></div>
      <button type="button" className="button" data-graph-back="true" onClick={() => openRunGraph(workflowRunId)}>Back to graph</button>
      <FeedEntry author="Task" text={run.prompt} />
      {run.events.map((event, index) => event.type === "message" && event.text.trim()
        ? <AgentReply key={index} author={run.providerName} text={event.text} /> : null)}
      <RunActivity run={run} />
    </>
  );
}
