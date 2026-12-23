import { useEffect } from "react";
import { AgentGraphView } from "../graphs/AgentGraphView.js";
import { WorkflowGraphView } from "../graphs/WorkflowGraphView.js";
import { focusPrompt } from "../composer.js";
import { catalogs, isLoadingModels } from "../connectors.js";
import { effortLabel, usageRows, workflowAgentAccess, workflowAgentLabel, workflowStatusLabels } from "../labels.js";
import { app, appSignal } from "../state.js";
import { showView, workspace } from "../workspace.js";
import {
  MAX_PLAN_GOAL, activePlannerRun, addGraphTemplate, addWorkflowTemplate, changePlanner, editPlan, graphDefinition, isWaitingForFreebuff,
  isWorkflowInProgress, loadPlannerModels, newAgentGraph, newPlan, newWorkflow, openAgentExecution, openAgentGraph, openPlanner, openSolo, openWorkflow,
  openWorkflowRun, planner, plannerRoute, refreshWorkflows, stopPlanner, submitPlan, workflowById, workflowState,
} from "../workflows.js";
import type { PlannerTurn } from "../workflows.js";
import { AgentReply, Facts, FeedEntry, WorkflowBadge } from "./Feed.js";
import { WorkflowEditor } from "./WorkflowEditor.js";
import { AttemptPage, WorkflowDetail, WorkflowRunPage } from "./WorkflowPages.js";

function SavedItem({ title, name, meta, current, onClick }: { title: string; name: string; meta: string; current: boolean; onClick: () => void }) {
  return (
    <button type="button" className="sidebar-item workflow-workflow" title={title} aria-current={current || undefined} onClick={onClick}>
      <span className="workflow-marker" />
      <span className="connector-row">
        <span className="workflow-item-name">{name}</span>
        <span className="connector-row-status">{meta}</span>
      </span>
    </button>
  );
}

/** Files that could not be read are reported in place of the items they would have been. */
function FileIssues({ issues, kind }: { issues: ReadonlyArray<{ file: string; error: string }>; kind: string }) {
  if (!issues.length) return null;
  return (
    <p className="workflow-empty" title={issues.map((entry) => `${entry.file}: ${entry.error}`).join("\n")}>
      {`${issues.length} ${kind} file${issues.length === 1 ? "" : "s"} could not be read.`}
    </p>
  );
}

export function WorkflowsSidebar() {
  appSignal.use();
  const { view, saved, graphs, graphIssues, executions, executionIssues } = workflowState;
  const selected = view.kind === "detail" ? view.id : view.kind === "edit" ? view.draft.id : view.kind === "graph" ? view.workflowId : undefined;
  const followed = [...app.workflowRuns.values()].filter((run) => isWaitingForFreebuff(run) || (run.smart && isWorkflowInProgress(run))).reverse();
  const graphRuns = [...executions.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 10);
  return (
    <aside id="workflows-sidebar" className="sidebar-panel" aria-labelledby="workflows-sidebar-title" hidden={workspace.view !== "workflows"}>
      <h2 id="workflows-sidebar-title" className="sidebar-title">Workflows</h2>
      <button type="button" id="plan-workflow" className="button sidebar-action sidebar-primary" aria-current={view.kind === "plan" || undefined}
        onClick={openPlanner}>Plan a workflow</button>
      <button type="button" id="new-workflow" className="button sidebar-action" onClick={newWorkflow}>
        <span aria-hidden="true">+</span>
        {" "}New workflow
      </button>
      <button type="button" id="new-agent-graph" className="button sidebar-action" onClick={newAgentGraph}>
        <span aria-hidden="true">+</span>
        {" "}New agent graph
      </button>
      <div className="sidebar-list">
        <button type="button" id="select-solo" className="sidebar-item" aria-current={view.kind === "solo" || undefined} aria-controls="workflows" onClick={openSolo}>
          <span className="workflow-marker" aria-hidden="true" />
          {" "}Solo
        </button>
        <div id="workflow-list" className="workflow-list">
          {followed.map((run) => (
            <button key={run.id} type="button" className="button sidebar-action" title={run.goal ?? run.workflowName} onClick={() => openWorkflowRun(run.id)}>
              {isWaitingForFreebuff(run) ? "Freebuff reply needed" : `Smart · ${workflowStatusLabels[run.status]}`}
            </button>
          ))}
          {saved.map((workflow) => (
            <SavedItem key={workflow.id} title={workflow.description || workflow.name} name={workflow.name} current={workflow.id === selected}
              meta={`${workflow.steps.length} ${workflow.steps.length === 1 ? "step" : "steps"}`} onClick={() => openWorkflow(workflow.id)} />
          ))}
          {!saved.length && <p className="workflow-empty">No saved workflows yet.</p>}
        </div>
      </div>
      <div className="sidebar-section">
        <h3>Agent graphs</h3>
        <div id="agent-graph-list" className="workflow-list">
          {graphs.map(({ data }) => (
            <SavedItem key={data.id} title={data.description || data.name} name={data.name} current={view.kind === "agent-graph" && view.graphId === data.id}
              meta={data.legacy ? "Workflow projection" : `${data.agents.length} ${data.agents.length === 1 ? "agent" : "agents"}`}
              onClick={() => openAgentGraph(data.id)} />
          ))}
          <FileIssues issues={graphIssues} kind="graph" />
          {!graphs.length && !graphIssues.length && <p className="workflow-empty">No agent graphs yet.</p>}
        </div>
      </div>
      <div className="sidebar-section">
        <h3>Graph runs</h3>
        <div id="graph-run-list" className="workflow-list">
          {graphRuns.map((execution) => (
            <button key={execution.id} type="button" className="sidebar-item workflow-history-run" title={execution.definition.name}
              aria-current={view.kind === "agent-execution" && view.executionId === execution.id || undefined}
              onClick={() => openAgentExecution(execution.id)}>
              <WorkflowBadge status={execution.status}>
                {execution.status === "queued" ? "Queued" : workflowStatusLabels[execution.status as keyof typeof workflowStatusLabels] ?? execution.status}
              </WorkflowBadge>
              <span className="workflow-step-meta">{`${execution.definition.name} · ${new Date(execution.startedAt).toLocaleString()}`}</span>
            </button>
          ))}
          <FileIssues issues={executionIssues} kind="execution" />
          {!graphRuns.length && !executionIssues.length && <p className="workflow-empty">No graph runs yet.</p>}
        </div>
      </div>
      <button type="button" id="refresh-workflows" className="button sidebar-action" disabled={workflowState.busy || workflowState.graphsBusy}
        onClick={() => void refreshWorkflows()}>Refresh</button>
    </aside>
  );
}

function TemplateCard({ name, description, parts, action, onAdd }: { name: string; description: string; parts: string[]; action: string; onAdd: () => void }) {
  return (
    <div className="workflow-template">
      <h3>{name}</h3>
      <p className="workflow-note">{description}</p>
      <p className="diff-meta">{parts.join(" → ")}</p>
      <button type="button" className="button button-small" onClick={onAdd}>{action}</button>
    </div>
  );
}

function Solo({ hidden }: { hidden: boolean }) {
  const { templates, graphTemplates, saved } = workflowState;
  return (
    <div id="workflow-solo" hidden={hidden}>
      <div className="library-header">
        <h1 id="solo-title" tabIndex={-1}>Solo</h1>
        <p>One agent reviews the selected project and reports in Chats.</p>
      </div>
      <section className="workflow-card" aria-labelledby="solo-title">
        <div className="workflow-flow" aria-label="Your task, then one agent, then a run report">
          <div className="workflow-step">Your task</div>
          <div className="workflow-link" aria-hidden="true">→</div>
          <div className="workflow-step workflow-agent">Selected connector</div>
          <div className="workflow-link" aria-hidden="true">→</div>
          <div className="workflow-step">Run report</div>
        </div>
        <div className="workflow-footer">
          <button type="button" id="use-solo" className="button button-primary" onClick={() => { showView("chats"); focusPrompt(); }}>
            Use Solo{" "}
            <span aria-hidden="true">→</span>
          </button>
        </div>
      </section>
      <section id="workflow-templates" aria-labelledby="workflow-templates-title" hidden={!templates.length && !graphTemplates.length}>
        <h2 id="workflow-templates-title" className="workflow-templates-title">Templates</h2>
        <p>Add a reviewed, linear workflow to your saved workflows, then run it in a project.</p>
        <div id="workflow-template-list" className="workflow-template-list">
          {templates.map((template) => {
            const added = saved.some((workflow) => workflow.id === template.id);
            return (
              <TemplateCard key={template.id} name={template.name} description={template.description} parts={template.steps.map((step) => step.title)}
                action={added ? "Open saved template" : "Add to my workflows"} onAdd={() => void addWorkflowTemplate(template, added)} />
            );
          })}
        </div>
        <h3 id="graph-templates-title" className="workflow-templates-title" hidden={!graphTemplates.length}>Agent graph templates</h3>
        <div id="graph-template-list" className="workflow-template-list">
          {graphTemplates.map((template) => (
            <TemplateCard key={template.id} name={template.name} description={template.description} parts={template.agents.map((agent) => agent.name)}
              action="Add to my graphs" onAdd={() => void addGraphTemplate(template)} />
          ))}
        </div>
      </section>
    </div>
  );
}

function Panel() {
  const { view, graph, agentGraph } = workflowState;
  switch (view.kind) {
    case "solo":
    case "plan":
      return null;
    case "agent-graph":
    case "agent-execution":
      return agentGraph && <AgentGraphView model={agentGraph.model} />;
    case "graph":
      if (!graphDefinition(view)) return <p className="workflow-empty">This workflow is no longer available.</p>;
      return graph && <WorkflowGraphView key={graph.key} model={graph.model} />;
    case "edit":
      return <WorkflowEditor key={view.draft.id} draft={view.draft} existing={view.existing} />;
    case "attempt": {
      const run = app.runs.get(view.runId);
      return run ? <AttemptPage run={run} workflowRunId={view.workflowRunId} /> : <p className="workflow-empty">This recorded attempt is no longer available.</p>;
    }
    case "run": {
      const run = app.workflowRuns.get(view.runId);
      return run ? <WorkflowRunPage key={run.id} run={run} /> : <p className="workflow-empty">Loading this workflow run…</p>;
    }
    case "detail": {
      const workflow = workflowById(view.id);
      return workflow ? <WorkflowDetail workflow={workflow} /> : <p className="workflow-empty">This workflow is no longer saved.</p>;
    }
  }
}

function PlannerMessage({ turn: { prompt, result, error } }: { turn: PlannerTurn }) {
  const totals = usageRows(result?.usage);
  return (
    <section className="conversation-turn">
      <FeedEntry author="You" text={prompt} />
      {result && (
        <>
          {result.failed ? <p className="workflow-error">{result.reply}</p> : <AgentReply author="Workflow planner" text={result.reply} />}
          {totals.length ? <Facts items={totals} /> : <p className="connector-note">The provider reported no usage.</p>}
          {result.workflow && (
            <ol className="workflow-plan-steps">
              {result.workflow.steps.map((step) => (
                <li key={step.id}>
                  {`${step.title} · ${step.kind === "agent"
                    ? `${workflowAgentLabel(step)}${step.effort ? ` · ${effortLabel(step.effort)}` : ""} · ${workflowAgentAccess(step)}`
                    : `${step.judgeStepId ? "Automatic review" : "Human review"} · up to ${step.maxRevisions} ${step.maxRevisions === 1 ? "revision" : "revisions"}`}`}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
      {error && <p className="workflow-error">{error}</p>}
    </section>
  );
}

function Planner() {
  const shown = workflowState.view.kind === "plan";
  useEffect(() => { if (shown) loadPlannerModels(); });
  const { providers, provider, models, model } = plannerRoute();
  const { busy, goal, turns } = planner;
  const active = activePlannerRun();
  const loading = Boolean(provider && isLoadingModels(provider));
  const status = planner.message || (busy ? "Planning your workflow…"
    : active ? "Finish or stop the planner before planning again."
    : !provider ? "Set up a connector to plan a workflow."
    : loading ? `Loading ${providers.find((entry) => entry.id === provider)?.name ?? "connector"} models…`
    : catalogs[provider]?.localError);
  return (
    <section id="workflow-planner" aria-labelledby="workflow-planner-title" hidden={!shown}>
      <div className="library-header">
        <h1 id="workflow-planner-title">Workflow planner</h1>
        <p>Describe a goal, then review the subagents and gates in the draft.</p>
      </div>
      <div id="workflow-plan-messages" className="feed" aria-live="polite">
        {turns.map((turn, index) => <PlannerMessage key={index} turn={turn} />)}
      </div>
      <form id="workflow-plan-form" className="connector-card" onSubmit={(event) => { event.preventDefault(); void submitPlan(); }}>
        <div className="workflow-field-row">
          <label className="model-field">
            <span className="planner-connector-label">
              Planner connector
              <span id="workflow-plan-loading" className="loading-icon" aria-hidden="true" hidden={!loading} />
            </span>
            {" "}
            <select id="workflow-plan-provider" className="connector-input" disabled={busy || !providers.length} value={provider ?? ""}
              onChange={(event) => changePlanner({ provider: event.target.value })}>
              {providers.map((connector) => <option key={connector.id} value={connector.id}>{connector.name}</option>)}
            </select>
          </label>
          <label className="model-field">
            Model
            <select id="workflow-plan-model" className="connector-input" disabled={busy || loading || !provider} value={model}
              onChange={(event) => changePlanner({ model: event.target.value })}>
              <option value="">Connector default</option>
              {models.map((entry) => <option key={entry.id} value={entry.id}>{entry.name === entry.id ? entry.id : `${entry.name} (${entry.id})`}</option>)}
            </select>
          </label>
        </div>
        <label className="model-field" htmlFor="workflow-plan-goal">
          Goal or follow-up{" "}
          <textarea id="workflow-plan-goal" className="workflow-input" rows={3} maxLength={MAX_PLAN_GOAL} required value={goal}
            onChange={(event) => changePlanner({ goal: event.target.value })} />
        </label>
        <div className="workflow-actions">
          <button type="submit" id="workflow-plan-send" className="button button-primary" disabled={busy || Boolean(active) || loading || !provider || !goal.trim()}>Send</button>
          <button type="button" id="workflow-plan-stop" className="button" hidden={!active} disabled={active?.status === "stopping"} onClick={stopPlanner}>Stop</button>
          <button type="button" id="workflow-plan-edit" className="button" hidden={!planner.draft} disabled={busy} onClick={editPlan}>Edit draft</button>
          <button type="button" id="workflow-plan-new" className="button" hidden={!turns.length} disabled={busy} onClick={newPlan}>New plan</button>
        </div>
        <p id="workflow-plan-status" className="connector-note" role="status">{status}</p>
      </form>
    </section>
  );
}

export function WorkflowsView() {
  appSignal.use();
  const { kind } = workflowState.view;
  const graph = kind === "graph" || kind === "agent-graph" || kind === "agent-execution";
  return (
    <main id="workflows" className={graph ? "library graph-active" : "library"} hidden={workspace.view !== "workflows"}>
      <Solo hidden={kind !== "solo"} />
      <div id="workflow-panel" className="workflow-panel" hidden={kind === "solo" || kind === "plan"}><Panel /></div>
      <Planner />
    </main>
  );
}
