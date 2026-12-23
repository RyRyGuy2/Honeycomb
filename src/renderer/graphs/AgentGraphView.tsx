import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { supportsWorktreeEditing } from "../../shared/editing.js";
import { MAX_GRAPH_AGENTS, MAX_GRAPH_TASK, graphDraftIssues } from "../../shared/agent-graph.js";
import type { GraphAgent, GraphDefinition, GraphEdge, GraphExecution, GraphExecutionAgent } from "../../shared/agent-graph.js";
import { CAPABILITY_PROVENANCE, graphCapabilities, graphCapabilityFacts, graphCapabilityNotes } from "../../shared/graph-capabilities.js";
import { graphReplay } from "../../shared/graph-replay.js";
import { Field, NumberField } from "../fields.js";
import { EDGE_KINDS, POLICY_LIMITS, definitionAgent, edgeLabel, executionActive, runtimeName, runtimeOf, statusLabel } from "./agent-graph.js";
import type { AgentGraphModel } from "./agent-graph.js";
import { GraphCanvasView, ZoomControls } from "./canvas.js";

const MAX_EVENTS = 16;
const MAX_MESSAGES = 14;
type State = ReturnType<AgentGraphModel["snapshot"]>;
type Open = State & { definition: GraphDefinition };

const EDGE_DESCRIPTIONS: Record<GraphEdge["kind"], string> = {
  delegation: "The source may request a bounded task for the target. The target starts only when you delegate or approve a delegation.",
  dependency: "The target waits for the source task to complete successfully. Failure blocks the target with a retry or skip decision.",
  "result-forwarding": "The source’s bounded result is delivered to the target’s next task once. It is treated as untrusted data.",
  communication: "Explicit messages are queued for the target’s next safe turn. They are not injected into a running provider.",
};

function displayStatus(state: Open, configId: string) {
  if (state.definition.legacy) return "Compatibility";
  return statusLabel(runtimeOf(state.execution, configId)?.status ?? "pending");
}

function activityFor(state: Open, agent: GraphAgent) {
  const runtime = runtimeOf(state.execution, agent.id);
  if (runtime) {
    if (runtime.error) return runtime.error;
    if (runtime.currentRunId) return "A turn is running.";
    if (runtime.task) return `Queued task: ${runtime.task}`;
    if (runtime.result) return runtime.result;
    if (runtime.status === "queued") return "Waiting for a turn slot.";
    if (runtime.status === "blocked") return "Waiting for a prerequisite.";
    if (runtime.status === "pending") return "Ready for a task.";
  }
  return agent.instructions;
}

function subtitle(state: State) {
  const { definition, execution } = state;
  if (state.openFailure) return state.openFailure;
  if (!definition) return state.errorMessage || "Loading…";
  const parts: string[] = [];
  if (execution) {
    const queued = execution.agents.filter((agent) => agent.status === "queued").length;
    const approvals = execution.approvals.filter((approval) => approval.status === "pending").length;
    parts.push("Execution", statusLabel(execution.status));
    if (queued) parts.push(`${queued} queued`);
    if (approvals) parts.push(`${approvals} approval${approvals === 1 ? "" : "s"}`);
  } else if (state.saved) {
    parts.push("Saved graph", `${definition.agents.length} agent${definition.agents.length === 1 ? "" : "s"}`);
    if (state.dirty) parts.push("unsaved changes");
  } else parts.push("Draft", "not saved yet");
  if (definition.legacy) parts.push("This is a read-only workflow projection. Edit the original workflow instead.");
  else if (execution && !executionActive(execution)) parts.push("This execution has finished. Its recorded state is read-only.");
  return parts.join(" · ");
}

function EdgeKindOptions() {
  return EDGE_KINDS.map(([kind, label]) => <option key={kind} value={kind}>{label}</option>);
}

function Facts({ rows }: { rows: ReadonlyArray<readonly [string, string]> }) {
  return (
    <dl className="agent-graph-facts">
      {rows.flatMap(([label, value]) => [<dt key={`${label}-label`}>{label}</dt>, <dd key={label}>{value}</dd>])}
    </dl>
  );
}

function AgentForm({ model, agent, onChange }: { model: AgentGraphModel; agent: GraphAgent; onChange: (change: Partial<GraphAgent>) => void }) {
  const connectors: Array<{ id: string; name: string }> = model.options.connectors().filter((connector) => !connector.hidden);
  if (agent.providerId === "freebuff") connectors.push({ id: "freebuff", name: "Freebuff (manual handoff)" });
  if (agent.providerId && !connectors.some((connector) => connector.id === agent.providerId)) {
    connectors.push({ id: agent.providerId, name: `${agent.providerId} (unavailable)` });
  }
  return (
    <>
      <Field label="Name">
        <input className="workflow-input" type="text" maxLength={80} autoComplete="off" value={agent.name}
          onChange={(event) => onChange({ name: event.target.value })} />
      </Field>
      <Field label="Connector">
        <select className="workflow-input" value={agent.providerId}
          onChange={(event) => onChange({ providerId: event.target.value as GraphAgent["providerId"] })}>
          <option value="">Choose a connector</option>
          {connectors.map((connector) => <option key={connector.id} value={connector.id}>{connector.name}</option>)}
        </select>
      </Field>
      <Field label="Model" hint="Optional. The connector default is used when empty.">
        <input className="workflow-input" type="text" maxLength={200} placeholder="Connector default" autoComplete="off" value={agent.model}
          onChange={(event) => onChange({ model: event.target.value })} />
      </Field>
      <Field label="Thinking effort">
        <input className="workflow-input" type="text" maxLength={40} placeholder="Connector default" autoComplete="off" value={agent.effort}
          onChange={(event) => onChange({ effort: event.target.value })} />
      </Field>
      <Field label="Mode" hint="Code agents use the selected project. Chat agents do not.">
        <select className="workflow-input" value={agent.mode} onChange={(event) => onChange({ mode: event.target.value === "code" ? "code" : "chat" })}>
          <option value="chat">Chat</option>
          <option value="code">Code</option>
        </select>
      </Field>
      <Field label="Time limit (seconds)">
        <NumberField className="workflow-input workflow-number" value={agent.timeoutMs / 1000} min={30} max={1800}
          onChange={(seconds) => onChange({ timeoutMs: seconds * 1000 })} />
      </Field>
      <label className="workflow-check">
        <input type="checkbox" checked={agent.edit} disabled={agent.mode !== "code" || !supportsWorktreeEditing(agent.providerId)}
          onChange={(event) => onChange({ edit: event.target.checked })} />
        <span>Edit in an isolated worktree</span>
      </label>
      <Field label="Instructions" hint="Up to 4,000 characters. Task text is added when this agent runs.">
        <textarea className="workflow-input" rows={5} maxLength={4_000} placeholder="What should this agent do?" value={agent.instructions}
          onChange={(event) => onChange({ instructions: event.target.value })} />
      </Field>
      {agent.providerId && (
        <>
          {graphCapabilityNotes(agent).map((note) => <p key={note} className="workflow-note">{note}</p>)}
          <details className="agent-graph-capabilities">
            <summary>What this connector can do</summary>
            <Facts rows={graphCapabilityFacts(graphCapabilities(agent.providerId))} />
            <p className="agent-graph-note">{CAPABILITY_PROVENANCE}</p>
          </details>
        </>
      )}
    </>
  );
}

function DelegationForm({ model, execution, runtime }: { model: AgentGraphModel; execution: GraphExecution; runtime: GraphExecutionAgent }) {
  const [edgeId, setEdgeId] = useState("");
  const [task, setTask] = useState("");
  const edges = execution.definition.edges.filter((edge) =>
    edge.from === runtime.configId && (edge.kind === "delegation" || edge.kind === "communication"));
  const chosen = edges.find((edge) => edge.id === edgeId)?.id ?? edges[0]?.id;
  return (
    <>
      <h3>Delegate or message</h3>
      {chosen === undefined
        ? <p className="agent-graph-note">Add a delegation or communication relationship from this agent first.</p>
        : (
          <>
            <Field label="Relationship">
              <select className="workflow-input" value={chosen} onChange={(event) => setEdgeId(event.target.value)}>
                {edges.map((edge) => (
                  <option key={edge.id} value={edge.id}>
                    {`${edgeLabel(edge.kind)} → ${definitionAgent(execution.definition, edge.to)?.name ?? edge.to}`}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Task or message">
              <textarea className="workflow-input" rows={3} maxLength={MAX_GRAPH_TASK} placeholder="Bounded task or message" value={task}
                onChange={(event) => setTask(event.target.value)} />
            </Field>
            <button type="button" className="button button-primary"
              onClick={() => void model.sendDelegation(runtime.configId, chosen, task).then((sent) => { if (sent) setTask(""); })}>Send</button>
          </>
        )}
    </>
  );
}

function ExecutionAgent({ model, state, configId }: { model: AgentGraphModel; state: Open; configId: string }) {
  const { execution } = state;
  const agent = definitionAgent(state.definition, configId);
  const runtime = runtimeOf(execution, configId);
  const edit = model.agentEdit(configId);
  if (!agent || !edit) return null;
  const busy = runtime?.status === "queued" || runtime?.status === "running";
  return (
    <>
      <h2>{agent.name}</h2>
      {runtime && (
        <>
          <Facts rows={[
            ["Status", runtime.status === "queued" ? "Queued · waiting for a turn slot" : statusLabel(runtime.status)],
            ["Attempts", String(runtime.attempts.length)],
            ["Session", runtime.conversationId ?? "Starts with the first task"],
          ]} />
          {runtime.error && <p className="workflow-error">{runtime.error}</p>}
          {runtime.result && <><h3>Latest result</h3><p className="agent-graph-activity">{runtime.result}</p></>}
          {runtime.conversationId && (
            <button type="button" className="button button-small"
              onClick={() => model.options.onOpenConversation(runtime.conversationId!, runtime.currentRunId ?? runtime.attempts.at(-1)?.runId)}>
              Open Honeycomb conversation
            </button>
          )}
          {["failed", "blocked", "cancelled", "skipped"].includes(runtime.status) && (
            <button type="button" className="button button-small" onClick={() => void model.retryAgent(configId)}>Retry this agent</button>
          )}
          {busy && <p className="agent-graph-note">This agent is owned by the execution. Stop the graph before changing or removing it.</p>}
        </>
      )}
      <h3>Configuration</h3>
      <AgentForm model={model} agent={edit} onChange={(change) => model.editAgent(configId, change)} />
      <p className="workflow-note">Changes apply to future turns. A running turn keeps its prompt and permissions.</p>
      <button type="button" className="button button-primary" onClick={() => void model.applyAgentEdit(configId)}>Apply agent changes</button>
      {state.editable && (
        <button type="button" className="button button-small" disabled={busy} onClick={() => model.removeAgent(configId)}>Remove agent from execution</button>
      )}
      {runtime && execution && executionActive(execution) && <DelegationForm model={model} execution={execution} runtime={runtime} />}
      <p className="agent-graph-note">
        Native provider resume, live steering, and provider child agents are unavailable. This agent continues through bounded Honeycomb conversation context.
      </p>
    </>
  );
}

function DraftAgent({ model, state, agent }: { model: AgentGraphModel; state: Open; agent: GraphAgent }) {
  return (
    <>
      <h2>{agent.name}</h2>
      <AgentForm model={model} agent={agent} onChange={(change) => model.changeAgent(agent.id, change)} />
      {state.editable && (
        <>
          <button type="button" className="button button-small" onClick={() => model.duplicateAgent(agent.id)}>Duplicate agent</button>
          <button type="button" className="button button-small" onClick={() => model.removeAgent(agent.id)}>Remove agent</button>
        </>
      )}
    </>
  );
}

function EdgeInspector({ model, state, edge }: { model: AgentGraphModel; state: Open; edge: GraphEdge }) {
  const from = definitionAgent(state.definition, edge.from)?.name ?? edge.from;
  const to = definitionAgent(state.definition, edge.to)?.name ?? edge.to;
  return (
    <>
      <h2>{edgeLabel(edge.kind)}</h2>
      <p className="agent-graph-detail">{`${from} → ${to}`}</p>
      <p className="agent-graph-note">{EDGE_DESCRIPTIONS[edge.kind]}</p>
      {state.editable && !state.execution && (
        <Field label="Relationship type">
          <select className="workflow-input" value={edge.kind}
            onChange={(event) => model.changeEdgeKind(edge.id, event.target.value as GraphEdge["kind"])}><EdgeKindOptions /></select>
        </Field>
      )}
      {state.editable && (
        <button type="button" className="button button-small" onClick={() => model.removeEdge(edge.id)}>Remove relationship</button>
      )}
    </>
  );
}

function EventList({ events }: { events: GraphExecution["events"] }) {
  return (
    <ol className="agent-graph-events">
      {events.slice(-MAX_EVENTS).reverse().map((entry, index) => (
        <li key={index}>{`${new Date(entry.at).toLocaleTimeString()} · ${entry.text}`}</li>
      ))}
    </ol>
  );
}

function count(amount: number, one: string, many: string) {
  return `${amount} ${amount === 1 ? one : many}`;
}

/** A recording only. Moving the slider never starts, resumes, or re-sends anything. */
function Replay({ model, state, execution }: { model: AgentGraphModel; state: Open; execution: GraphExecution }) {
  if (execution.revision < 2) return null;
  const frame = graphReplay(execution, state.replayRevision);
  return (
    <section className="agent-graph-inspector-section">
      <h3>Recorded replay</h3>
      <input className="agent-graph-replay" type="range" min={1} max={execution.revision} step={1} value={frame.revision}
        aria-label="Replay revision" onChange={(event) => model.setReplay(Number(event.target.value))} />
      <button type="button" className="button button-small" onClick={() => model.setReplay(undefined)}>Show latest</button>
      <p className="agent-graph-note">
        {`Revision ${frame.revision} of ${execution.revision}. Recorded: ${count(frame.attempts.length, "attempt", "attempts")}, `
          + `${count(frame.messages.length, "message", "messages")}, ${count(frame.approvals.length, "approval", "approvals")}. Nothing is started by replaying.`}
      </p>
      <EventList events={frame.events} />
      <p className="agent-graph-note">{`Not replayed: ${frame.missing.join("; ")}.`}</p>
    </section>
  );
}

/** A list alternative to the canvas, so every agent and relationship stays reachable by keyboard. */
function Outline({ model, state }: { model: AgentGraphModel; state: Open }) {
  const { definition } = state;
  const name = (id: string) => definitionAgent(definition, id)?.name ?? id;
  return (
    <section className="agent-graph-inspector-section">
      <h3>Outline</h3>
      <ol className="agent-graph-outline">
        {definition.agents.map((agent) => (
          <li key={agent.id}>
            <button type="button" className="button button-small" onClick={() => model.selectAgent(agent.id)}>{agent.name}</button>
            <span className="agent-graph-note">{displayStatus(state, agent.id)}</span>
          </li>
        ))}
      </ol>
      {definition.edges.length > 0 && (
        <>
          <h3>Relationships</h3>
          <ul className="agent-graph-outline">
            {definition.edges.map((edge) => (
              <li key={edge.id}>
                <button type="button" className="button button-small" onClick={() => model.selectEdge(edge.id)}>{`${name(edge.from)} → ${name(edge.to)}`}</button>
                <span className="agent-graph-note">{edgeLabel(edge.kind)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function ExecutionSettings({ model, state, execution }: { model: AgentGraphModel; state: Open; execution: GraphExecution }) {
  const { worktree } = execution;
  return (
    <>
      <Facts rows={[
        ["Status", statusLabel(execution.status)],
        ["Started", new Date(execution.startedAt).toLocaleString()],
        ["Definition revision", String(execution.definitionRevision)],
        ["Queued agents", String(execution.agents.filter((agent) => agent.status === "queued").length)],
        ["Project", execution.folder?.name ?? "Chat only"],
        ["Worktree", worktree ? `${worktree.branch} from ${worktree.baseCommit.slice(0, 10)}` : "None yet. The first editing agent creates one."],
      ]} />
      {worktree && (
        <p className="agent-graph-note">
          Every Code agent works in this worktree. A running writer keeps the others waiting, and you review and apply its changes in Chats.
        </p>
      )}
      {execution.error && <p className="workflow-error">{execution.error}</p>}
      <p className="agent-graph-note">
        Select an agent to inspect its session, retry a failure, or delegate a task. The canvas shows the immutable definition snapshot plus versioned live changes.
      </p>
      {!executionActive(execution) && (
        <button type="button" className="button button-small" onClick={() => void model.deleteExecution()}>Delete this run record</button>
      )}
      <Replay model={model} state={state} execution={execution} />
    </>
  );
}

function DraftSettings({ model, state }: { model: AgentGraphModel; state: Open }) {
  const { definition } = state;
  const { policies } = definition;
  const issues = graphDraftIssues(definition);
  const policy = (field: keyof typeof POLICY_LIMITS) => (
    <NumberField className="workflow-input workflow-number" value={policies[field]} min={POLICY_LIMITS[field][0]} max={POLICY_LIMITS[field][1]}
      onChange={(value) => model.changePolicy({ [field]: value })} />
  );
  return (
    <>
      <Field label="Name">
        <input className="workflow-input" type="text" maxLength={80} autoComplete="off" value={definition.name}
          onChange={(event) => model.changeGraph({ name: event.target.value })} />
      </Field>
      <Field label="Description">
        <input className="workflow-input" type="text" maxLength={400} autoComplete="off" value={definition.description}
          onChange={(event) => model.changeGraph({ description: event.target.value })} />
      </Field>
      <Field label="Maximum concurrent agents"
        hint="Agents overlap only up to the lower of this limit and the agent run limit in Settings. Code agents wait for the running turns to finish.">
        {policy("maxConcurrentAgents")}
      </Field>
      <Field label="Maximum tasks">{policy("maxTasks")}</Field>
      <Field label="Maximum messages">{policy("maxMessages")}</Field>
      <label className="workflow-check">
        <input type="checkbox" checked={policies.approveDelegations} onChange={(event) => model.changePolicy({ approveDelegations: event.target.checked })} />
        <span>Ask before a delegation starts another agent</span>
      </label>
      {issues.length > 0 && (
        <>
          <h3>Before this graph can run</h3>
          <ul className="agent-graph-issues">{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>
        </>
      )}
      <p className="agent-graph-note">
        {definition.legacy ? "Legacy workflow projections cannot be edited here."
          : "Graphs save separately from workflows. Adding a relationship never starts work by itself."}
      </p>
      {state.saved && state.graphId && !definition.legacy && (
        <button type="button" className="button button-small" onClick={() => void model.deleteGraph()}>Delete graph</button>
      )}
    </>
  );
}

function Approvals({ model, execution }: { model: AgentGraphModel; execution: GraphExecution }) {
  const pending = execution.approvals.filter((approval) => approval.status === "pending");
  return (
    <section className="agent-graph-inspector-section">
      <h3>Delegation approvals</h3>
      {!pending.length && <p className="agent-graph-note">No delegations are waiting for approval.</p>}
      {pending.map((approval) => (
        <div key={approval.id} className="agent-graph-approval">
          <p>{`${runtimeName(execution, approval.from)} → ${runtimeName(execution, approval.to)}`}</p>
          <p className="agent-graph-note">{approval.task}</p>
          <div className="workflow-actions">
            <button type="button" className="button button-small button-primary" onClick={() => void model.decideApproval(approval.id, true)}>Approve</button>
            <button type="button" className="button button-small" onClick={() => void model.decideApproval(approval.id, false)}>Reject</button>
          </div>
        </div>
      ))}
    </section>
  );
}

function Messages({ execution }: { execution: GraphExecution }) {
  const entries = execution.messages.slice(-MAX_MESSAGES).reverse();
  return (
    <section className="agent-graph-inspector-section">
      <h3>Recorded messages</h3>
      {!entries.length && <p className="agent-graph-note">No messages have been recorded.</p>}
      {entries.map((entry, index) => (
        <div key={index} className="agent-graph-message">
          <p className="agent-graph-message-head">
            {`${entry.kind} · ${entry.from ? `${runtimeName(execution, entry.from)} → ` : ""}${runtimeName(execution, entry.to)}`}
          </p>
          <p className="agent-graph-activity">{entry.text}</p>
          <p className="agent-graph-note">{entry.status === "delivered" ? "Delivered" : entry.status === "failed" ? "Failed" : "Queued"}</p>
        </div>
      ))}
    </section>
  );
}

function Inspector({ model, state }: { model: AgentGraphModel; state: Open }) {
  const { definition, execution, selected } = state;
  const agent = selected?.kind === "agent" ? definitionAgent(definition, selected.id) : undefined;
  const edge = selected?.kind === "edge" ? definition.edges.find((entry) => entry.id === selected.id) : undefined;
  return (
    <>
      {agent ? execution
        ? <ExecutionAgent key={agent.id} model={model} state={state} configId={agent.id} />
        : <DraftAgent key={agent.id} model={model} state={state} agent={agent} />
        : edge ? <EdgeInspector model={model} state={state} edge={edge} />
          : (
            <>
              <h2>{definition.legacy ? "Workflow projection" : execution ? "Execution" : "Graph settings"}</h2>
              {definition.legacy && (
                <p className="workflow-note">
                  This graph is a read-only projection of an existing workflow. The legacy runner owns its gates and revisions.
                </p>
              )}
              {execution ? <ExecutionSettings model={model} state={state} execution={execution} /> : <DraftSettings model={model} state={state} />}
              <Outline model={model} state={state} />
            </>
          )}
      {execution && (
        <>
          <Approvals model={model} execution={execution} />
          <Messages execution={execution} />
          <section className="agent-graph-inspector-section">
            <h3>Recorded activity</h3>
            {execution.events.length ? <EventList events={execution.events} /> : <p className="agent-graph-note">No activity has been recorded.</p>}
          </section>
        </>
      )}
    </>
  );
}

function RunDialog({ model, definition }: { model: AgentGraphModel; definition: GraphDefinition }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const first = useRef<HTMLTextAreaElement>(null);
  const [tasks, setTasks] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    dialog.current?.showModal();
    first.current?.focus();
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const filled = Object.fromEntries(Object.entries(tasks).map(([id, task]) => [id, task.trim()]).filter(([, task]) => task));
    if (!Object.keys(filled).length) {
      setError("Choose a task for at least one agent.");
      return;
    }
    setStarting(true);
    try {
      await model.start(filled);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setStarting(false);
    }
  }

  return (
    <dialog ref={dialog} className="agent-graph-dialog" onClose={model.closeRunDialog}>
      <form method="dialog" className="agent-graph-dialog-form" onSubmit={(event) => void submit(event)}>
        <h2>{`Run ${definition.name}`}</h2>
        <p className="agent-graph-note">Give each agent a bounded task. Agents without a task stay unstarted and can be delegated to later.</p>
        {definition.agents.map((agent, index) => (
          <Field key={agent.id} label={agent.name}>
            <textarea ref={index ? undefined : first} className="workflow-input" rows={3} maxLength={MAX_GRAPH_TASK} placeholder={`Task for ${agent.name}`}
              value={tasks[agent.id] ?? ""} onChange={(event) => setTasks({ ...tasks, [agent.id]: event.target.value })} />
          </Field>
        ))}
        <p className="workflow-error" hidden={!error}>{error}</p>
        <div className="workflow-actions">
          <button type="submit" className="button button-primary" disabled={starting}>{starting ? "Starting…" : "Start graph"}</button>
          <button type="button" className="button button-small" onClick={() => dialog.current?.close()}>Cancel</button>
        </div>
      </form>
    </dialog>
  );
}

function Header({ model, state }: { model: AgentGraphModel; state: State }) {
  const title = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { if (model.takeTitleFocus()) title.current?.focus(); });
  const { definition, execution, editable } = state;
  const runIssue = model.runDisabledReason();
  const source = state.connectionSource;
  return (
    <header className="agent-graph-header">
      <div className="agent-graph-heading">
        <h1 ref={title} tabIndex={-1}>{definition?.name || "Agent graph"}</h1>
        <p>{subtitle(state)}</p>
      </div>
      <div className="agent-graph-controls">
        <button type="button" className="button button-small" onClick={model.options.onBack}>Workflows</button>
        <button type="button" className="button button-small" disabled={!editable || (definition?.agents.length ?? 0) >= MAX_GRAPH_AGENTS}
          onClick={model.addAgent}>Add agent</button>
        <select className="workflow-input agent-graph-edge-kind" aria-label="Relationship type for a new connection" disabled={!editable}
          value={state.edgeKind} onChange={(event) => model.setEdgeKind(event.target.value as GraphEdge["kind"])}><EdgeKindOptions /></select>
        <button type="button" className="button button-small" hidden={Boolean(execution)} disabled={!editable || !state.canUndo} onClick={model.undo}>Undo</button>
        <button type="button" className="button button-small" hidden={Boolean(execution)} disabled={!editable || !state.canRedo} onClick={model.redo}>Redo</button>
        <span className="agent-graph-connect-hint" hidden={!source}>
          {source && `Connecting from ${definitionAgent(definition, source)?.name ?? source}. Choose a target.`}
        </span>
        <button type="button" className="button button-small" onClick={model.arrange}>Auto-layout</button>
        <button type="button" className="button button-small" onClick={() => model.canvas.fit()}>Fit</button>
        <ZoomControls canvas={model.canvas} />
        <button type="button" className="button button-small button-primary" hidden={Boolean(execution)}
          disabled={state.saving || !state.dirty || Boolean(definition?.legacy)} onClick={() => void model.save()}>Save</button>
        <button type="button" className="button button-small button-primary" hidden={Boolean(execution)} disabled={Boolean(runIssue)}
          title={runIssue} onClick={model.openRunDialog}>Run graph</button>
        <button type="button" className="button button-small" hidden={!execution || !executionActive(execution)}
          disabled={!execution || execution.status === "stopping"} onClick={() => void model.stop()}>Stop graph</button>
        <button type="button" className="button button-small" aria-expanded={state.inspectorOpen} aria-controls="agent-graph-editor-inspector"
          onClick={() => model.setInspector(!state.inspectorOpen)}>{state.inspectorOpen ? "Hide inspector" : "Show inspector"}</button>
      </div>
    </header>
  );
}

function AgentCard({ model, state, agent }: { model: AgentGraphModel; state: Open; agent: GraphAgent }) {
  const { canvas } = model;
  const runtime = runtimeOf(state.execution, agent.id);
  const source = state.connectionSource;
  const connecting = source === agent.id;
  const provider = model.options.connectors().find((connector) => connector.id === agent.providerId)?.name ?? (agent.providerId || "No connector");
  const status = runtime?.status === "queued" ? "Queued · waiting for a turn slot" : displayStatus(state, agent.id);

  function choose() {
    if (source) model.finishConnection(agent.id);
    else model.selectAgent(agent.id);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose();
    } else if (event.key.toLowerCase() === "c") {
      event.preventDefault();
      model.startConnection(agent.id);
    } else if (event.key === "Escape" && source) {
      event.preventDefault();
      model.cancelConnection();
    } else canvas.nudge(agent.id, event);
  }

  return (
    <div className={`agent-graph-node${connecting ? " connecting" : ""}${source && !connecting ? " connect-target" : ""}`} tabIndex={0} role="button"
      data-status={runtime?.status ?? "pending"} data-agent-id={agent.id}
      aria-pressed={state.selected?.kind === "agent" && state.selected.id === agent.id}
      aria-label={`${agent.name}, ${provider}, ${status}. Select to inspect. Press C to connect. Use Alt and arrow keys to move.`}
      {...canvas.nodeProps(agent.id)} onKeyDown={onKeyDown}
      onClick={() => { if (!canvas.clickSuppressed()) choose(); }}>
      <span className="agent-graph-node-name">{agent.name}</span>
      <span className="agent-graph-node-provider">{`${provider}${agent.model ? ` · ${agent.model}` : ""}`}</span>
      <span className="agent-graph-node-status">{status}</span>
      <span className="agent-graph-node-activity">{activityFor(state, agent)}</span>
      <button type="button" className="agent-graph-node-connect" data-connect={agent.id} disabled={!state.editable}
        aria-label={`${connecting ? "Cancel connection from" : "Start a connection from"} ${agent.name}`}
        onClick={(event) => {
          event.stopPropagation();
          if (connecting) model.cancelConnection();
          else model.startConnection(agent.id);
        }}>
        <span className="agent-graph-node-connect-face">{connecting ? "Cancel" : "Connect"}</span>
      </button>
    </div>
  );
}

export function AgentGraphView({ model }: { model: AgentGraphModel }) {
  model.use();
  model.canvas.use();
  const state = model.snapshot();
  const { definition } = state;
  const open = definition ? { ...state, definition } : undefined;
  const name = (id: string) => definitionAgent(definition, id)?.name ?? id;

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape" && state.connectionSource) {
      model.cancelConnection();
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key !== "z" && key !== "y") return;
    // Text fields keep their own undo.
    if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select")) return;
    event.preventDefault();
    if (key === "z" && !event.shiftKey) model.undo();
    else model.redo();
  }

  return (
    <section className="agent-graph agent-graph-editor" onKeyDown={onKeyDown} onBlur={model.endFieldEdit}>
      <Header model={model} state={state} />
      <div className="agent-graph-messages">
        <p className="workflow-error" role="alert" hidden={!state.errorMessage}>{state.errorMessage}</p>
        <p className="workflow-note" role="status" hidden={!state.noteMessage}>{state.noteMessage}</p>
      </div>
      <div className={`agent-graph-layout${state.inspectorOpen ? "" : " inspector-hidden"}`}>
        <GraphCanvasView canvas={model.canvas} markerId="agent-graph-editor-arrow" ids={definition?.agents.map((agent) => agent.id) ?? []}
          label="Agent graph canvas. Use arrow keys to pan, plus and minus to zoom, and Home to fit."
          edges={(definition?.edges ?? []).map((edge) => ({
            id: edge.id, from: edge.from, to: edge.to, kind: edge.kind,
            label: `${edgeLabel(edge.kind)}: ${name(edge.from)} to ${name(edge.to)}. Select to inspect.`,
            title: `${edgeLabel(edge.kind)}: ${name(edge.from)} → ${name(edge.to)}`,
          }))}
          onEdge={model.selectEdge}>
          {open?.definition.agents.map((agent) => <AgentCard key={agent.id} model={model} state={open} agent={agent} />)}
        </GraphCanvasView>
        <aside id="agent-graph-editor-inspector" className="agent-graph-inspector" aria-label="Agent graph inspector" hidden={!state.inspectorOpen}>
          {open && <Inspector model={model} state={open} />}
        </aside>
      </div>
      <p className="agent-graph-save-status" role="status">{state.saveStatus}</p>
      {open && state.runDialogOpen && <RunDialog model={model} definition={open.definition} />}
    </section>
  );
}
