# Honeycomb workflow builder design

**Status:** Implemented. The workflow builder described here shipped and is in use; this document is its design of record. Anything marked *Next* is planned and not implemented. The storage, gate fields, and IPC sections below replace the earlier v1 draft, which described project-local files and `type`/`onReject` fields that the code does not have.

This document refines section 3 of [`design-order.md`](./design-order.md). Graph-native authoring and execution are designed separately in [`agent-graph-plan.md`](./agent-graph-plan.md) and are not part of the saved workflow format.

## 1. Summary

A workflow is a saved, ordered list of subagent steps and review gates that the user builds, plans, or copies from a template, and then runs in a chosen project.

- Each subagent step chooses a connector, an optional model and thinking effort, a mode (Code or Chat), whether it edits in the workflow worktree, a prompt, which earlier results it receives, and a time limit.
- Gates pause the run for a human decision, or for an automatic reviewer step that returns a structured verdict. A rejection reruns a named earlier step with bounded feedback, up to a revision cap.
- Step results are handed forward as bounded prompt text, never as a raw transcript.
- One Git worktree is created for the workflow run and shared by every Code step, so a planning step and a later editing step look at the same files. The runner never commits, merges, rebases, or pushes.
- A Freebuff step is manual: Honeycomb copies the prompt, the user sends it in Freebuff and pastes the reply back.
- A run appears in Workflows as a timeline and in Chats as the chat that started it. Saved workflows and Smart workflows are also projected onto a read-only graph canvas.

The format is deliberately linear: no parallel steps, no conditions, no dynamic subagent spawning, no automatic apply, and no shell steps. Graph features belong to the agent graph surface, not to this format.

## 2. Goals

- Let a user create, plan, save, reopen, edit, run, and delete a workflow entirely in the UI.
- Allow a different connector, model, effort, mode, and time limit per step, subject to each connector's real capability.
- Pass bounded results, the user's workflow prompt, and gate feedback between steps.
- Keep at least one review gate available for every editing workflow.
- Keep run state inspectable, stoppable, and recoverable after a restart.
- Reuse the existing run service, provider adapters, worktree manager, event stream, usage reporting, and diff review instead of adding a second execution engine.
- Keep definitions portable data in Honeycomb's own library, so a workflow saves without a project and older project files can be imported.

## 3. Non-goals for the saved workflow format

- Parallel steps, conditional edges, or a DAG scheduler.
- Automatic commit, merge, rebase, or push.
- Shell or command steps, `cwd`, `args`, environment variables, or executable paths.
- Secrets, API keys, tokens, or credentials.
- Delegation to subagents Honeycomb did not start.
- Cross-project or cloud-synced workflows.
- Changing a step's connector mid-run outside the saved order.

## 4. Surface and boundaries

The existing boundary is unchanged.

- **Renderer:** owns the Workflows view, the editor, the planner, the run timeline, and the read-only graph canvas. It never spawns a provider or reads project files directly.
- **Preload:** exposes typed wrappers for each workflow channel plus `onWorkflowChanged`.
- **Main process:** owns the workflow library, validation, gate decisions, provider execution, worktrees, and run records.
- **Shared contracts:** `src/shared/contracts.ts` holds the types that cross IPC; `src/shared/workflows.ts` holds pure validation, limits, template building, prompt handoff, the `/workflow` resolver, and usage helpers.

The runner composes the existing run service and worktree manager. Each agent step is one ordinary Honeycomb run with a generated run id, tagged with its parent `workflowRunId`. The timeline links to that run, which keeps its own Chats transcript, activity, diff, and review controls.

## 5. Definition format

Saved workflows live in Honeycomb's library at:

```text
<userData>/workflows/<workflow-id>.json
```

The library, not the project, is authoritative. On startup Honeycomb copies any `<project>/.honeycomb/workflows/*.json` found in a saved project into the library once and writes `.project-workflows-imported`. Original project files are left untouched, existing library ids win, and project files added later are not re-imported.

The filename must match the definition id, and the id must be URL-safe:

```text
^[a-z0-9][a-z0-9-]{0,63}$
```

There is no schema version field. Unknown fields are rejected rather than ignored, so a newer file fails loudly instead of running with silently dropped behavior.

### Example

```json
{
  "id": "build-honeycomb-local",
  "name": "Build Honeycomb (no Freebuff)",
  "description": "The reviewed milestone loop without the manual Freebuff contribution step.",
  "steps": [
    {
      "id": "plan",
      "kind": "agent",
      "title": "Plan — Codex",
      "providerId": "codex",
      "model": "",
      "effort": "",
      "mode": "code",
      "edit": false,
      "prompt": "Inspect the plan and the relevant source. Report acceptance criteria, exact files and focused tests.",
      "inputs": [],
      "output": "plan",
      "timeoutMs": 600000
    },
    {
      "id": "implement",
      "kind": "agent",
      "title": "Implement — OpenCode",
      "providerId": "opencode",
      "model": "",
      "effort": "",
      "mode": "code",
      "edit": true,
      "prompt": "Implement only the planned milestone in this worktree, then run the focused tests.",
      "inputs": ["plan"],
      "output": "implementation",
      "timeoutMs": 900000
    },
    {
      "id": "approve",
      "kind": "gate",
      "title": "Human approval",
      "feedbackStepId": "revision",
      "maxRevisions": 2
    }
  ]
}
```

### Definition fields

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Stable id; matches the filename; lowercase letters, digits and dashes. |
| `name` | string | Display name, up to 80 characters. |
| `description` | string | Short explanation, up to 400 characters; may be empty. |
| `steps` | array | Ordered steps, 1–20. At least one must be a subagent step. |

### Subagent step

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Unique step id in the definition. |
| `kind` | `"agent"` | Runs one connector. |
| `title` | string | Short label, up to 80 characters; also the step's name in prompts and timelines. |
| `providerId` | `WorkflowProviderId` | A CLI connector, or `freebuff` for a manual handoff. |
| `model` | string | Optional, up to 200 characters. Blank means the connector's own model. |
| `effort` | string | Optional, up to 40 characters. Blank means the connector default. |
| `mode` | `"code"` or `"chat"` | Code sees the selected project; Chat has no project access. |
| `edit` | boolean | Edits in the workflow worktree. Requires Code mode and a connector that supports worktree editing. |
| `prompt` | string | The step's own instruction, 1–4,000 characters. |
| `inputs` | string[] | Up to 8 earlier step ids whose results are handed to this step. |
| `output` | string | Optional name, up to 60 characters, shown when a later step reads this result. |
| `timeoutMs` | number | 30 seconds to 30 minutes; defaults to 5 minutes. |

A Freebuff step uses `mode: "chat"`, `edit: false`, and blank `model` and `effort`: the model is chosen inside Freebuff, so storing one would be a promise Honeycomb cannot keep.

### Gate step

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Unique step id. |
| `kind` | `"gate"` | Pauses the run for a decision. |
| `title` | string | Short label, up to 80 characters. |
| `feedbackStepId` | string | An earlier subagent step that receives a rejection. |
| `judgeStepId` | string, optional | The agent step immediately before the gate whose verdict decides it. Omit for human review. |
| `maxRevisions` | number | 0–5; counts rejections handled by this gate. Defaults to 2. |

A gate can only send feedback to an earlier subagent step, and an automatic gate cannot loop back across another gate, so a workflow stays one ordered loop instead of a nest of cycles.

## 6. Limits

```ts
MAX_WORKFLOW_STEPS = 20
MAX_STEP_PROMPT = 4_000
MAX_HANDOFF = 3_500
MAX_WORKFLOW_GOAL = 2_000
MAX_GATE_FEEDBACK = 2_000
MAX_FREEBUFF_REPLY = 16_000
MAX_STEP_INPUTS = 8
MAX_GATE_REVISIONS = 5
DEFAULT_GATE_REVISIONS = 2
MIN_STEP_TIMEOUT_MS = 30_000
MAX_STEP_TIMEOUT_MS = 30 * 60_000
DEFAULT_STEP_TIMEOUT_MS = 5 * 60_000
```

Library files over 1 MB are refused, and `/workflow` arguments are capped at 8,000 characters before parsing.

## 7. Validation

Validation runs in the renderer for inline messages, in the main process on save, and again in the runner before the first step. All three call the same pure function, so a definition that saves is a definition that can run.

- `kind` accepts `agent` and `gate` only; each has its own field allowlist.
- Step ids are safe and unique; the workflow id matches the filename.
- At least one subagent step exists.
- `mode` is Code or Chat; `edit` requires Code mode and a connector where `supportsWorktreeEditing()` is true.
- A connector that only edits must be an editing Code step and can never be a planner, reviewer, judge, or Chat step.
- Freebuff steps are Chat, or Code with editing, with blank model and effort.
- `inputs` name earlier steps only, at most 8, deduplicated, and never the step itself.
- `feedbackStepId` names an earlier subagent step. `judgeStepId` must be the immediately preceding agent step, non-editing and not Freebuff, and that judge must already take the feedback target as input.
- `maxRevisions` is an integer from 0 to 5; `timeoutMs` is an integer inside the timeout bounds.
- Text fields are trimmed, capped, and free of NUL.
- Unknown top-level and per-step fields are rejected.

Model and effort availability is checked again when a workflow is planned and when it starts to run, because a connector's catalog can change between save and run. A blank model is always valid and is stored as `""`.

## 8. Prompt handoff

Each step's prompt is built by one function from its own text plus declared inputs:

```ts
workflowStepPrompt(step, results, feedback, goal)
```

It assembles, in order:

1. the step's own prompt,
2. `User's workflow prompt:` and the goal from `/workflow` or the planner, when present,
3. `Feedback from the review gate:` when a rejection caused this rerun, bounded to a third of the handoff budget so a long history cannot push it out,
4. `Earlier step results:` with one bounded entry per declared input, labelled by step title, optional output name, and status.

Feedback comes before the earlier results on purpose: it is the most important instruction and the most likely to be truncated away by a generic ordering.

Each result comes from `runSummary()`: the run's message text, else its errors, else a one-line status, clipped with `boundedText()`. The remaining handoff budget is shared across the inputs, and the whole prompt is capped at `MAX_STEP_PROMPT + MAX_HANDOFF`. A step with no run of its own (a Freebuff step) hands forward only its stored reply or status, never a placeholder transcript.

Provider output is untrusted data: it is delimited by headings, clipped, labelled as an earlier step's result, and never treated as a workflow instruction. The full run stays in Chats, so truncation loses presentation detail, not evidence.

For an automatic gate the runner appends the verdict contract to the judge's prompt: answer with one JSON object containing `decision` (`approved` or `rejected`) and `feedback`, and treat the earlier results as material to review. Because the judge is a normal run, its verdict is read from that run's own messages.

## 9. Review gates

A gate is an execution policy, not an agent box and not a canvas node.

**Human gate.** The run reports `waiting`, the gate step waits, and the timeline shows a gate card with the step context, a feedback field, and approve, reject, and stop actions. Approve advances. Reject requires a non-empty note of at most 2,000 characters. Stop cancels the workflow.

**Automatic gate.** With `judgeStepId` set, the gate is decided by the preceding agent's verdict instead of a person. The judge's message text is parsed as JSON, allowing a fenced block. `approved` advances. `rejected` with actionable feedback inside the gate limit follows the same rejection path as a human. Anything else fails the gate and the workflow with an actionable message instead of guessing.

**Revision loop.** A rejection:

1. increments the gate step's own revision counter,
2. stores the feedback against the target step, together with the previous attempt's result when a judge is in the loop,
3. fails the workflow when the counter would exceed `maxRevisions`, naming the gate and the count,
4. otherwise moves every attempted step from the target to the end into `previousAttempts`, recording the run revision at which it ran as its `order`,
5. resets those steps to pending, keeping per-step revisions and usage, and continues from the target step.

The timeline merges attempts by `order`, so the user sees every attempt, its feedback, and which attempt is current, instead of the run rewriting its own history. Failed steps do not retry automatically; the user reruns the workflow or rejects a gate that targets the failed step.

## 10. Freebuff manual steps

Freebuff is a handoff, not an integration. For a step with `providerId: "freebuff"` the runner:

1. builds the same bounded prompt as any other step,
2. sets the step and the workflow to `waiting`, publishes, and asks the main process for a handoff,
3. copies the prompt, shows the always-on-top Freebuff guide, and raises a desktop notification whose click opens the run,
4. waits for the user.

The run view offers **Copy prompt** and **Submit reply**. A submitted reply must be 1–16,000 characters without NUL; it becomes the step's recorded result and is handed to later steps. Stopping resolves the handoff as cancelled and cancels the workflow. A Freebuff step that starts after a worktree exists may attach that worktree to the handoff so the reply describes real changes; a terminal's own worktree may be attached when the run has none, and never replaces a different one.

Freebuff's time is tracked, not estimated: the step keeps `activeIntervals`, the run view starts and pauses the clock, closing the Freebuff terminal stops it, and unclosed intervals are discarded on restart so app downtime is never counted as task time.

## 11. Runtime

```text
running -> waiting -> running -> completed
                    -> stopping -> cancelled
                    -> failed
                    -> interrupted   (on restart)
```

A saved workflow is exclusive: it starts only when no chat, Smart workflow, or graph execution is active, and chats wait while it runs. Starting also requires:

- the library to still contain the definition,
- the definition to validate,
- a project when any step uses Code mode, with that same project still selected,
- a Git project where a worktree is needed (`worktrees.inspect()` before the first step).

Connector detection is not a separate pre-flight gate: if the connector for a step is missing when the step starts, that step fails and the workflow stops with the existing connector setup guidance.

Steps run in order, one at a time. A step starts one normal run with `providerId`, prompt, mode, model, effort, time limit, and the parent `workflowRunId`. Once a worktree exists, later Code steps also pass its id: the run service verifies that it belongs to the selected project, is neither applied nor discarded, and acquires a reader or writer lease, so a read-only review and an editing step can share one checkout across different connectors without breaking the one-provider-per-chat rule.

Stopping sets `stopping`, closes a waiting gate or Freebuff handoff, stops the active provider run, and waits for the runner loop to unwind. The worktree is never discarded automatically: the existing review, apply, keep, and discard controls remain, and applying or discarding updates the workflow record.

Every state change increments the run's `revision` and publishes a full `WorkflowRun` snapshot, so the renderer never re-derives state. On restart, a `running`, `waiting`, or `stopping` record is restored as `interrupted`, its active steps become `cancelled`, and its worktree state is re-read from the worktree store. Resuming from the last completed step is not supported; the user starts a new run.

## 12. Persistence

| Data | Location | Notes |
| --- | --- | --- |
| Workflow definitions | `<userData>/workflows/<id>.json`, mode 0600 | Written to `<id>.json.tmp` and renamed, serialized, validated on read; an unreadable file is left out of the list and named in the graph migration report. |
| Workflow runs | `<userData>/workflow-runs.json` | `{ "version": 1, "runs": [...] }`; serialized writes; invalid entries dropped on load. |
| Smart workflow runs | `<userData>/smart-runs.json` | Same store and shape as workflow runs. |
| Graph layouts | Agent graph layout store, keyed by workflow or run scope | Revision-checked, debounced 250 ms, validated against current step ids. |
| Freebuff usage | Usage ledger | Workflow step usage is recorded to the ledger, not only to the run file. |

A run record holds the workflow id and name, a frozen copy of the definition (so editing a saved workflow never rewrites history), the project, the optional user prompt, status, timestamps, current step index, per-step state, previous attempts, the worktree, the aggregate error, the aggregated usage, the Smart state for a Smart run, and the revision.

Run records never enter the project, and definitions never contain run history, transcripts, worktree paths, or absolute paths.

## 13. IPC surface

Every channel goes through the existing `handle()` frame check.

| Channel | Request | Result |
| --- | --- | --- |
| `list-workflows` | — | `SavedWorkflow[]` |
| `workflow-templates` | — | `WorkflowDefinition[]` |
| `plan-workflow` | `WorkflowPlanRequest` | `WorkflowPlanReply` |
| `save-workflow` | `WorkflowDefinition` | `SavedWorkflow` |
| `delete-workflow` | id | `boolean` |
| `list-workflow-runs` | — | `WorkflowRun[]` |
| `start-workflow` | id | run id |
| `run-workflow-command` | `{ argument, projectPath? }` | run id |
| `stop-workflow` | run id | `void` |
| `workflow-decision` | `{ runId, decision, feedback? }` | `void` |
| `open-workflow-freebuff` | `{ runId, stepId }` | terminal id |
| `copy-workflow-freebuff` | `{ runId, stepId }` | `void` |
| `submit-workflow-freebuff` | `{ runId, stepId, reply }` | `void` |
| `copy-workflow-command` | id | `void` |
| `read-workflow-graph-layout` | `WorkflowGraphScope` | stored layout |
| `save-workflow-graph-layout` | `{ scope, layout, expectedRevision }` | stored layout |

Push channel: `honeycomb:workflow-changed` with `{ type: "run", run }`, `{ type: "open", runId }`, or `{ type: "definitions" }`. The renderer subscribes with `onWorkflowChanged` and treats the payload as authoritative. Streaming text is not duplicated into workflow events; the timeline reads it from the linked run through `onRunChanged`.

`list-workflows`, `workflow-templates`, `list-workflow-runs`, and `read-workflow-graph-layout` are part of the main process's read-only channel set. Mutating requests validate ids, run ownership, and the busy state before they act.

## 14. Renderer surfaces

The Workflows view keeps Solo and adds the builder surfaces around it.

- **Sidebar:** **Plan a workflow**, **New workflow**, **New agent graph**, Solo, the saved workflow list with step counts, runs that are waiting for Freebuff or running as Smart, **Agent graphs**, **Graph runs**, and **Refresh**.
- **Templates:** each built-in template shows its name, description, and step order. **Add to my workflows** copies it into the library; once added the button becomes **Open saved template**. Templates are never saved automatically.
- **Detail:** the step list with each step's connector, model, edit or read-only marker, and gate policy; **Run workflow**, **View graph**, **Edit**, and **Delete** with an inline confirmation; a hint naming the project the Code steps will use; a copyable `/workflow <id> <prompt>` command; and the ten most recent runs.
- **Editor:** name, description, and one card per step. Cards have move up, move down, and remove. Subagent cards show title, connector, model with the connector catalog as suggestions and **Connector default** as placeholder, effort, mode, time limit in seconds, the worktree edit toggle (only where mode and connector allow it), inputs as checkboxes over earlier subagent steps (disabled at the cap), prompt, and output name. Gate cards show title, the earlier subagent that receives feedback, allowed revisions, and the reviewer selector: **Human review**, or the immediately preceding agent when eligible. Changing a connector clears model and effort and normalizes Freebuff fields; switching to Chat clears editing; earlier-step references are sanitized on every edit. Validation messages appear inline and **Save** never reports success it did not observe.
- **Planner:** goal or follow-up text, planner connector and model, the reply history, **Send**, **Stop**, **Edit draft**, and **New plan**. Replies appear as chat text; a returned draft opens in the editor for review before it is saved.
- **Run view:** status, project, orchestrator for a Smart run, aggregate usage, **View graph**, **Workflow**, **Stop workflow**; a timeline over every attempt with step status, connector/model/effort/mode or gate policy, streamed text, tool activity, usage, review feedback, Freebuff replies, gate cards with approve/feedback/reject/stop, and Freebuff handoff cards with copy and submit; then Smart controls and notices, the reply of a Smart continuation, and the worktree card with base commit, branch, path, keep and discard, plus the reused diff review.
- **Graph view:** the read-only canvas in `src/renderer/workflow-graph.ts` over the projection in `src/shared/workflow-graph.ts`: pan, zoom, fit, minimap, inspector, keyboard move, per-scope layout, and navigation into a recorded attempt. Gates stay in the timeline, not on the canvas.

## 15. Entry points

A saved workflow starts four ways, all ending in the same runner:

1. **Run workflow** on the saved definition.
2. **New workflow** or a template, then run.
3. `/workflow` in Chats: `resolveWorkflowCommand()` accepts an id or a name, quotes a name containing spaces, and takes the longest matching name prefix before the goal, so `/workflow build honeycomb Goal` works unquoted. An ambiguous name reports the candidate ids instead of guessing. The goal is capped at 2,000 characters and is included in every step prompt.
4. **Continue as Smart** from a finished saved or Smart workflow: Smart starts with that workflow's recorded results and, when the worktree is still available in the same project, that worktree, so the next orchestration turn sees the actual work.

The planner is the reverse entry point: **Plan a workflow** drafts a definition. It runs as an ordinary run with `workflowPlanner` set, receives the available connectors, their model ids, their reported thinking efforts, and which connectors are editing-only, and answers with `{ reply, workflow | null }`. The reply may ask a question or report a limitation; `null` means no draft change. A returned draft is validated, given a fresh id or the previous draft's id on revision, and checked against the live catalog: an unavailable connector, an unknown model, an unsupported effort, or an input that points forward produces an actionable message and no draft. A planner run appears in Chats only once it finishes, with its prompt and events cleared, and it is never checkpointed.

## 16. Security

- Workflow files are data, never code: no step type executes an arbitrary command, and no field stores a path, an executable, an environment variable, or a secret.
- The main process owns every read and write; ids and paths are validated before use, and the run service enforces project ownership of a shared worktree.
- Provider output that flows into another step is untrusted, bounded, labelled, and never parsed as workflow data.
- Read-only Code steps keep the existing sandbox and tool restrictions of their connector; editing steps use the same scoped worktree permissions as a normal editing chat.
- Freebuff stays a manual handoff, so nothing typed in its terminal is claimed as a Honeycomb automation.
- The runner never commits, merges, rebases, pushes, keeps, or discards a worktree on its own.
- Run records, transcripts, and usage stay in Honeycomb's app data; the project gains no run history.

## 17. Failure handling

| Failure | Behavior |
| --- | --- |
| Invalid saved file | Not listed; the graph migration report names the file and the reason. Saving the same id replaces it. |
| Connector not connected | Fail before the step starts with the existing connector setup guidance. |
| Model or effort unavailable | Fail before the step starts with the connector's message; blank always works. |
| Project missing or changed | Refuse to start, naming the Code steps that need it. |
| Git worktree unavailable | Refuse to start before the first step when the project cannot provide one. |
| Provider sign-in failure | Fail that step, keep earlier results and the worktree, show the existing guidance. |
| Time limit or user stop | Cancel the active run, mark the workflow cancelled, keep partial output and the worktree. |
| Gate rejection | Rerun the target step with feedback until the revision cap. |
| Invalid judge verdict | Fail the gate and the workflow with an actionable message. |
| Revision cap reached | Fail the workflow, naming the gate and the count. |
| App restart during a run | Mark the run interrupted, keep the record and worktree for inspection. |
| Library write failure | Report it; never claim a definition was saved. |
| Layout save conflict | Keep the newer stored layout, report the conflict, keep the canvas usable. |

## 18. Testing

`test/workflow.test.mjs` covers templates validating against the current schema, blank-model round trips, planner catalog checks, rejection of fields that would turn a definition into a program, connector/ordering/limit rules, bounded handoff with feedback preserved, saving without a project, the one-time project import, `/workflow` resolution, a project-free Chat workflow, run-record round trips, ordered handoff, the Freebuff copy/reply/attach/stop paths, bounded feedback, preserved attempts after a reopen, automatic gates approving and exhausting revisions, one shared worktree, stopping at a gate and mid-step, failed steps, start failures, and one-run-at-a-time with interrupted restore.

`test/workflow-graph.test.mjs` covers the projection: agents and real input edges with no invented gate nodes, recorded attempts only, and Smart delegation only when a coordinator turn was recorded. `test/graph-layout-persistence.test.mjs` covers revision-checked, debounced layout writes and failure reporting.

Verify with:

```powershell
npm run typecheck
npm test
```

Manual smoke: add **Build Honeycomb (no Freebuff)** to the library, run it in a small Git project, approve at the gate, reject once with feedback, confirm the second attempt appears with its feedback, then approve and review the diff. Plan a workflow from a goal, save the draft, and start it from Chats with `/workflow`. Confirm no project file and no library file contains run history.

## 19. Milestones

### M1 — Format, library, and runner

**Done.** Definition schema and limits, the app-data library with the one-time project import, the linear runner, human and automatic gates, revision loops, Freebuff handoffs, one shared worktree, run records, and fake-provider tests.

### M2 — Editor and run UI

**Done.** Solo preserved, then saved workflows, templates, the step editor, the run timeline, gate and Freebuff controls, the reused diff review, and the `/workflow` command.

### M3 — Robustness

**Done.** Interrupted-run records, attempt history, stopping at every boundary, worktree keep and discard through existing controls, and coverage of the failure table above.

### M4 — Planning and projection

**Done.** The workflow planner, Smart continuation from a finished workflow, the read-only graph projection, and per-scope layouts.

### Next — Graph authoring and execution

Graph-native definitions, typed edges with delegation, dependency and communication semantics, parallel execution, and live graph management are designed separately in [`agent-graph-plan.md`](./agent-graph-plan.md). They extend the same run service and worktree primitives; the saved workflow format stays linear until that design passes its own phases.

## 20. Acceptance criteria

A user can:

1. Open **Workflows**, create a workflow, and choose one connector for planning and another for implementation, with a different model per step or a blank model for each connector's default.
2. Add a human gate and an automatic reviewer gate with a bounded revision count.
3. Save without a project, reopen from the library, edit, copy a template, and delete after confirmation.
4. Run it in a Git project and see each step's status, streamed output, usage, and live status in Chats.
5. Approve a plan at a gate, or reject it and see the planning step rerun with the feedback.
6. Review the implementation diff in the shared worktree, reject once, and see the revision attempt beside the first.
7. Stop the run at a gate or mid-step and keep or discard the worktree afterward.
8. Hand a step to Freebuff, paste the reply, and see it handed to the next step.
9. Restart the app and find the run recorded as interrupted instead of running.
10. Start a saved workflow from Chats with `/workflow <name> <prompt>`.
11. Plan a workflow from a goal, review the draft, and save it.
12. Open a saved workflow and a finished run on the graph canvas, move nodes, reopen, and find the layout retained.
13. Confirm that no project file and no library file contains a secret, a shell command, or run history.
