# Honeycomb: the finished product and the plan to finish it

**Date:** 14 December 2026  
**Baseline:** branch `dev` at `8462c17`, plus uncommitted live-usage work and the untracked connector activity plan.  
**Purpose:** one place that shows what Honeycomb must be when it is finished, what already works, what is missing, and the order to finish it.

This plan does not replace the detailed designs. It points to them and adds the missing work.

Related documents:

| Document | Use |
| --- | --- |
| [design-order.md](./design-order.md) | Original milestones and verification rules. |
| [documents-tab-implementation-plan.md](./documents-tab-implementation-plan.md) | Detailed design for the Documents tab. Ready to build; no code exists yet. |
| `docs/connector-activity-terminal-plan.md` | Detailed design for the live connector panel. Ready to build; no code exists yet. Not committed, so it is not linked. |
| [agent-graph-plan.md](./agent-graph-plan.md) | Graph phases 0–8. Phases 0–6 are in use; phase 7 is partial. |
| [routing-mcp-design.md](./routing-mcp-design.md), [routing-mcp-progress.md](./routing-mcp-progress.md) | Routing and MCP design and history. |
| [mcp-setup.md](./mcp-setup.md), [runtime.md](./runtime.md) | How the MCP adapter and durable runtime work. |
| [next-steps.md](./next-steps.md) | Live checks and small routing defects still open. |
| [usage-tracking-next-plan.md](./usage-tracking-next-plan.md) | Usage work in five priorities. |
| [continuous-workflows-progress.md](./continuous-workflows-progress.md) | Continuous Smart jobs and their known gaps. |

---

## 1. What the finished product is

Honeycomb 1.0 is a local Windows desktop app that lets one person direct many coding agents from one place. The user installs agent command-line tools once. Honeycomb finds them, states what each one can do, and runs them for reviews, edits, saved workflows, agent graphs and external MCP clients.

### 1.1 The four promises

1. **One workspace, many agents.** Chat, Code, Workflows, Agent graphs, Documents and external MCP clients use the same run service, provider adapters and Git worktree rules. A connector is configured once.
2. **Nothing changes the project without review.** An editing run works in its own Git worktree. The user sees the base commit, the files and the diff. Apply makes one local commit after an explicit approval. Honeycomb never merges, pushes or applies by itself.
3. **Accepted work is durable.** The background runtime keeps MCP work after the MCP client or the desktop window exits. A run that was interrupted is marked, never replayed. A stopped run keeps its worktree.
4. **Reports are honest.** Unknown quotas, models, account balances and tool activity stay unknown. Estimates are labeled. A connector is never shown as "ready" only because it appears in a list. No second CLI is started to make a panel look busy.

Honeycomb adds no account system and no analytics service. Prompts go only to the connector the user chooses.

### 1.2 The first-run journey

The finished product passes this journey on a clean Windows machine with one signed-in connector.

| Step | What the user does | Finished when |
| --- | --- | --- |
| 1 | Opens Honeycomb | The app opens to a checklist: add a connector, add a project, ask a question, make one reviewed edit, connect an MCP client. |
| 2 | Adds a connector | The catalog shows install, sign-in, version, models, roles and known limits for that connector. **Refresh** reports the truth. |
| 3 | Chats | A question returns a streamed answer with visible tool activity and a Stop control. History survives a restart. |
| 4 | Code | A request in **Edit in worktree** shows the branch, worktree and per-file diff. Apply is offered only after review. |
| 5 | Workflows | A saved workflow runs its steps, pauses at its gate and keeps each attempt. |
| 6 | Agent graphs | Two agents run a dependency with a bounded result handoff. One review applies the shared worktree. |
| 7 | MCP | The user writes the client entry from Settings, delegates a run from Codex, then from a second verified client, and reads the diff. |
| 8 | Usage | The tracker shows each connector's known windows, reset times and evidence. Unknown stays unknown. |
| 9 | Documents | The user creates a folder, edits Markdown, and asks a chat provider for a proposed change that is applied or discarded. |

### 1.3 The surfaces and their finished behavior

| Surface | Finished behavior | Done when |
| --- | --- | --- |
| **Chats** | Chat and Code modes, drafts, concurrent runs, follow-ups, bounded context, checkpoints, continue with another connector, worktree review and apply. | Two chats run at once; each keeps its messages and Stop; an edit is reviewed and applied or discarded. |
| **Workflows** | Saved workflows, planner, templates, human and judge gates, bounded revisions, continuous Smart jobs, recovery, quota parking. | A saved workflow survives a quota stop, a restart, and a gate rejection without losing work. |
| **Agent graphs** | Author, save, execute, inspect, replay and delete graphs. One shared worktree. Truthful capabilities. Native gates and bounded revisions. | A two-agent graph with a gate matches the legacy workflow gate behavior. |
| **Connectors** | Every supported connector has a truthful card: roles, models, setup, usage reader, live-check date. A listed connector says what is missing. | Every supported row has a live check; every listed row has a reason. |
| **Usage** | Per-account pools, reported and estimated windows, reset rules, budgets, alerts, full history. | A user can explain any percentage from saved evidence, and no estimate blocks work. |
| **Documents** | Nested Markdown folders with `overview.md`, editor, search, per-document chat with apply/discard/undo. | The documents plan passes its own done criteria. |
| **Settings** | Smart routing, route order, commit attribution, agent runs, MCP clients and workers, factory reset. Usage budgets and readings live in the Usage view. | Every setting is reachable without editing a file in the app-data folder. |
| **Runtime and MCP** | Durable runs, plans, assignments, leases, workers, artifacts, reviewed apply, client setup for the main MCP hosts. | A run survives client exit; apply requires desktop approval; each supported host has a tested entry. |
| **Release** | Signed installer and ZIP, versioned release notes, clean-machine check, documented limits. | A non-developer can install it without disabling security warnings. |

---

## 2. What is finished

"Shipped" means the code exists and tests cover it. "Live" means a signed-in run was made on this machine. The two are not the same, and this table separates them. States: **Shipped** = code and tests exist. **Partial** = it works, but a known limit or live check is missing. **Missing** = planned, no code. **Not verified** = not run live on this machine.

| Area | State | What works now | Evidence | Not verified |
| --- | --- | --- | --- | --- |
| Desktop shell | Shipped | Electron window, typed preload bridge, frame-origin IPC checks, app asset protocol, project picker, factory reset. | `src/main/index.ts`, `src/main/preload.cts`, `test/factory-reset.test.mjs` | — |
| Chats | Shipped | Chat and Code modes, model and thinking choice, 5–30 minute limits, streaming, Stop, follow-ups with bounded context, saved history, drafts. | `src/renderer/app.ts`, `src/service/runs.ts`, `test/chat.test.mjs` | Long live sessions with each connector. |
| Concurrent chats | Shipped | Independent chats, scoped events, per-chat Stop, sidebar running and unread marks, 1–4 turn limit. | [concurrent-chats-plan.md](./concurrent-chats-plan.md), `test/run-service.test.mjs` | With real connectors at a raised limit. |
| Editing in worktrees | Shipped | Branch and worktree per edit run, per-file diff, review token, apply as one local commit, keep or discard, leases, stale-review protection. | `src/service/worktree.ts`, `test/worktree.test.mjs` | Edit runs for most edit-only connectors. |
| Continuation and checkpoints | Shipped | Bounded task packet, **Continue with…**, checkpoint export (`.md` and `.json`), import, resume checks, quota warning at 15%. | `src/shared/continuation.ts`, `src/shared/checkpoints.ts`, `test/continuation.test.mjs`, `test/checkpoint.test.mjs` | Cross-machine resume is refused by design: an imported checkpoint is read only until its worktree exists here. Visual check of the dialogs. |
| Smart routing | Shipped | Saved route order, fallback modes, billing filter, quota pools, failure classes, automatic rotation, parking, durable handoff. | `src/shared/model-routes.ts`, `src/service/route-handoff.ts`, `test/route-selection.test.mjs` | The route editor was never seen in a running window. |
| Saved workflows | Shipped | List, planner, templates, steps, gates, revisions, step inputs, attempts, recovery, run outline, Freebuff handoff. | `src/service/workflow-runner.ts`, `test/workflow.test.mjs`, `test/workflow-recovery.test.mjs` | Quota parking; visual pass. |
| Continuous Smart jobs | Shipped | Versioned job, milestones, acceptance, budgets, review before completion, stop and resume, no replay. | `src/shared/continuous.ts`, `test/continuous-workflow.test.mjs` | Checkpoint export; visual pass. |
| Agent graphs | Shipped through phase 6 | Canvas, add/move/connect/delete, undo, layout, templates, validation, execution, shared worktree, live changes, delegation limits, capabilities, replay, outline, delete. | `src/service/agent-graph-execution.ts`, `test/agent-graph-execution.test.mjs`, `test/graph-*.test.mjs` | Graph-native gates, cutover, historical run migration, two real agents live. |
| CLI connectors | Shipped, uneven coverage | 20 adapters; detection; managed installs; quick setup; model lists for Codex, OpenCode, Claude, Kilo and others; read-only and edit paths; path overrides. | `src/providers/*`, `test/connectors.test.mjs`, `test/connector-discovery.test.mjs` | Live runs for most connectors; edit runs for edit-only connectors. |
| Chat connections | Shipped | Ollama, FreeLLMAPI, LM Studio, OpenRouter, Google Gemini (API key), llama.cpp, vLLM, custom OpenAI-compatible; encrypted keys; model discovery; test prompt; follow-ups. | `src/providers/http-chat.ts`, `src/service/chat-profiles.ts`, `test/http-chat.test.mjs` | Tool activity is not shown because these APIs do not report it. |
| Copilot paths | Partial | Microsoft Copilot for Windows through accessibility controls; Copilot Web in a hidden profile; clipboard fallbacks. | `src/providers/windows-copilot.ts`, `src/providers/copilot-web.ts`, `test/copilot-clipboard.test.mjs` | Fragile UI automation; only partly live-checked. |
| Freebuff and Freecode | Shipped as manual handoffs | Right-side Freebuff terminal panel, sessions, prompt copy, reply matching, timer; Freecode external terminal handoff. | `src/service/freebuff-session.ts`, `src/renderer/smart.ts`, `test/freebuff-matcher.test.mjs` | No automation by design; no reply import for Freecode. |
| Usage tracker | Shipped core, partial live data | JSONL journal, budgets, manual readings, activity, CSV, reset rules, OpenCode learning, Codex and OpenCode Go readers, Antigravity reader (in progress). | `src/shared/usage-journal.ts`, `src/service/usage-*.ts`, `test/usage-*.test.mjs` | Account identity, per-request accounting, reset editor, alerts, large-history scale. |
| MCP runtime | Shipped | Durable SQLite store, runs, plans, assignments, attempts, leases, workers, artifacts, recovery, authenticated local IPC, desktop start and restart. | `src/runtime/*`, `test/runtime.test.mjs`, `test/runtime-routing.test.mjs` | Packaged Electron run with `node:sqlite`; load beyond test sizes. |
| MCP adapter | Shipped | Stdio server with 12 tools, route list, project scoping, durable start, read, diff, cancel, worker claim and submit. | `src/mcp/server.ts`, `test/mcp-server.test.mjs`, `test/mcp-worker.test.mjs` | Claude Code setup; reviewed apply; worker management UI. |
| Documents tab | Missing | Nothing exists yet. Detailed plan is ready. | [documents-tab-implementation-plan.md](./documents-tab-implementation-plan.md) | Everything. |
| Connector activity panel | Missing | Only the Freebuff panel exists. Detailed plan is ready. | [connector-activity-terminal-plan.md](./connector-activity-terminal-plan.md) | Everything. |
| Windows release | Shipped, unsigned | `electron-builder` NSIS installer and ZIP, draft GitHub release workflow, version check, checksums. | `electron-builder.yml`, `.github/workflows/` | Code signing, auto-update, clean-machine install. |

**Recorded checks:** the repository has 52 test files. The last recorded full suite in the project documents is 434 passing tests on 10 December 2026 ([routing-mcp-progress.md](./routing-mcp-progress.md)). Later commits have their own tests. Run `npm test` for a current number before a release.

---

## 3. What still needs finishing

Each item has an ID, a size (S under a day, M one to three days, L over a week) and a done test.

### 3.1 UI

| ID | Work | Why it matters | Done when | Size |
| --- | --- | --- | --- | --- |
| UI-1 | **Documents tab.** Build the plan: `src/shared/documents.ts`, `src/service/document-store.ts`, `document-chat.ts`, `src/renderer/documents-view.ts`, IPC and preload, tests. | The only fully designed surface with no code. It gives projects a document workspace and a second use for chat providers. | The documents plan's done criteria pass, including overviews, dirty state, external-change guard, search, proposed changes and undo. | L |
| UI-2 | **Live connector panel.** Build the plan: one resizable right panel with **Live activity** and **Interactive terminal** modes. | Users want to see what the agent is doing. Today only Freebuff has a panel. | Desktop, workflow, graph and runtime runs show their own bounded events; unsupported detail says so; Freebuff still works; no second CLI starts. | L |
| UI-3 | **Connector catalog cards.** Show roles (Chat, Code, edit), model source, usage reader, last live check, and setup steps in the connector details. | Users cannot tell which connectors support review, edit or coordination. | Every connector card matches the capability matrix; no card promises an untested role. | M |
| UI-4 | **Usage editor.** Account and pool identity, plan windows, reset anchors, evidence details, alert thresholds. | The tracker is honest but hard to configure; unknown anchors stay unknown forever. | A user can set the real plan windows, see why a value is shown, and keep settings after restart. | L |
| UI-5 | **MCP panel.** Client setup for each host, connected workers, lease and queue view, pending apply requests, runtime log. | The MCP feature is now visible only as one Codex button. | A user can connect a client, see its runs and workers, and revoke a worker without editing JSON. | M |
| UI-6 | **First-run checklist.** The setup steps in section 1.2, with live status. | Setup still assumes knowledge of the README. | A new user can reach the first reviewed edit without reading a document. | M |
| UI-7 | **Visual and accessibility pass.** Screenshots of every view; keyboard, focus, contrast, reduced motion, narrow window, long names, empty states. | Several features state "not visually verified" in their own logs. | A written pass records each screen and each defect; all blocking defects are fixed. | M |

### 3.2 Connectors

| ID | Work | Why it matters | Done when | Size |
| --- | --- | --- | --- | --- |
| CON-1 | **Live verification and support tiers.** Give every connector a tier: **supported** (live-checked in this release) or **listed** (adapter-tested only, with a reason). Run one read-only check per supported connector and one edit check per supported edit connector. | Most adapters are proven by fixtures only. Edit-only execution is the largest correctness gap. | `docs/connector-matrix.md` is generated from the capability source and shows each connector's tier, date, run ID and result. | L |
| CON-2 | **Capability truth in one place.** `src/shared/editing.ts`, `free-agents.ts` and `graph-capabilities.ts` each hold part of the answer. | Three lists can drift, and then the UI promises what the adapter refuses. | One module owns roles; the others derive from it; a test compares every connector. | S |
| CON-3 | **Setup for every connector.** Install, sign in, refresh, test, model choice and limits in one card, including native installers and npm/uv paths. | Quick setup covers only some providers. | Every catalog entry has a setup path and a detection result; a missing native installer has a clear guide. | M |
| CON-4 | **Fix what live checks find.** Expect defects in edit-only connectors, Freebuff reply matching, Antigravity, Copilot and model lists. | No amount of UI work helps if a run fails. | Each defect has a regression test. | M |
| CON-5 | **Add Gemini CLI.** The design doc left it open; it is the largest free CLI missing from the catalog. | Google Gemini is available only as an HTTP chat profile today. | Adapter, discovery, setup, read-only review, model choice and tests; live check recorded. | M |
| CON-6 | **Next connectors, one at a time.** Candidates: Amp, Goose, Qwen Code, Aider, Crush, Factory Droid; Codebuff is paid; CodeArts needs account keys; TRAE and Zed stay excluded. | Growth should follow evidence, not a long list. | Each added connector passes the same matrix and setup rules. | M each |
| CON-7 | **Freebuff and Freecode decision.** Keep manual, or add an embedded handoff. | Manual is safe and works; an adapter has no vendor support. | A written decision; the UI matches it; no hidden automation. | S |

### 3.3 MCP

| ID | Work | Why it matters | Done when | Size |
| --- | --- | --- | --- | --- |
| MCP-1 | **Client setup for Codex, Claude Code, Cursor, VS Code and Claude Desktop.** Generalize `src/shared/mcp-setup.ts`; copy command and copy JSON for each. | Only Codex has a setup path. Claude Code is documented but not verified. | Each host has a tested setup action, a manual copy path and a written check date. | M |
| MCP-2 | **Reviewed apply from MCP.** A tool requests an apply; the desktop shows the diff and approval; the runtime applies and returns the commit. | MCP can read a diff but cannot finish the loop, so users fall back to the desktop. | No apply happens without a desktop approval; stale review is refused; the result is returned to the client. | L |
| MCP-3 | **Worker and queue management.** List workers, scopes, leases, checkpoints and queued runs; revoke a worker; cancel a queued run. | Worker tokens exist with no way to see or revoke them. | Settings shows live workers and leases; revoke stops future claims; tests cover scope and revocation. | M |
| MCP-4 | **Tools for the rest of the app.** Read-only usage summary and document access after UI-1; keep secret rejection and scoped IDs. | MCP clients can start work but cannot see the budget or the documents. | New tools are read-only by default, validated, documented and tested for authorization. | M |
| MCP-5 | **Protocol and security tests.** Auth-warning shape, route refresh, stale lease, cross-project access, oversized payloads, secret-looking fields. | Runtime tests exist; some response shapes are checked by hand only. | Tests cover each documented rule in `docs/mcp-setup.md`. | M |

### 3.4 Platform, data and parity

| ID | Work | Why it matters | Done when | Size |
| --- | --- | --- | --- | --- |
| ENG-1 | **Route health cleanup and `checkedAt`.** Add a cleanup pass and discovery timestamp to `list_routes`. | Stale `auth-required` rows accumulate; users cannot tell when discovery ran. | Old rows expire; each route shows `checkedAt`; tests cover both. | S |
| ENG-2 | **Saved workflow quota parking.** Reuse `route-handoff.ts` in `workflow-runner.ts`. | A saved workflow fails at a step when quota runs out; continuous Smart jobs already park safely. | A saved workflow pauses at a safe boundary, keeps its worktree and continues on a chosen route. | M |
| ENG-3 | **Continuous job checkpoints.** Create and resume checkpoint records for continuous jobs. | Export/resume works only for standalone runs. | A continuous job exports a handoff and resumes with its milestone state. | S |
| ENG-4 | **Graph-native gates and revisions.** One review decision before a dependent task; bounded revision count; parity with workflow gates. | The last graph phase 7 gap. Without it the old editor must stay. | A graph can express the Build Honeycomb gate; the legacy fixture outcomes match; templates use it. | L |
| ENG-5 | **Graph history migration and cutover.** Keep old records readable; migrate only after parity. | The old editor and new canvas both exist. | Old workflows, runs and `/workflow` resolve; a written cutover check passes; the old editor is removed only then. | L |
| ENG-6 | **Usage account identity and counters.** Priorities 1 and 2 of the usage plan. | Percentages can mix accounts and counter semantics. | Two accounts cannot share samples; replayed requests keep exactly-once totals. | L |
| ENG-7 | **Usage reset editor, alerts and scale.** Priorities 3 to 5. | Unknown anchors stay unknown; alerts are not wired; large history is untested. | Manual resets survive restart; alerts fire once per period; 100K events stay responsive. | L |
| ENG-8 | **Storage check.** The runtime uses `node:sqlite`, which prints an experimental warning on Node 24. | A packaged Electron build must open and recover the database. | A packaged app creates, reads, restarts and recovers `runtime.db`; the check is recorded. | S |
| ENG-9 | **Runtime and desktop run identity.** One run list, one truth for MCP runs in the desktop. | The runtime dialog and chats are separate histories; a user can lose track of a run. | Settings or a Runtime view lists every runtime run and its project; the deep link opens the same record. | M |
| SEC-1 | **Security and dependency review.** Token scopes, path containment, secret redaction, IPC surface, Electron hardening, dependency and license audit. | The app runs local CLIs, an authenticated runtime and untrusted provider output. | A written review closes or accepts each risk; the dependency audit and license inventory are recorded. | M |

---

## 4. Connector matrix

Roles use the current adapters, not vendor claims. "Live" is a signed-in run on this machine.

This table is a snapshot of adapter roles on 14 December 2026. It does not set the 1.0 support tier. `docs/connector-matrix.md` is the authoritative record: it is generated from the capability source and carries a tier, date and run ID for each row.

| Connector | Chat | Code review | Worktree edit | Usage reader | Live check |
| --- | --- | --- | --- | --- | --- |
| Codex | Yes | Yes | Yes | Reported quota | Yes (CLI and MCP) |
| OpenCode | Yes | Yes | Yes | Go windows; free-model learning | Partial (fixtures, installed CLI) |
| Claude Code | Yes | Yes | Yes | None (status line only) | No (CLI not installed) |
| Google Antigravity | Yes | Yes | No | `agy usage` reader | Partial |
| GitHub Copilot CLI | Yes | Yes | Yes | Published monthly schedule; manual | Partial |
| Kilo Code | Yes | Yes | Yes | Manual or budget | No |
| Kiro CLI | Yes | Yes | Yes | Manual or budget | No (sign-in recorded as missing) |
| CodeBuddy Code | Yes | Yes | Yes | Manual or budget | No |
| Junie CLI | Yes | Yes | Yes | Manual or budget | No |
| Cline CLI | No | No | Yes | Manual or budget | No |
| Darce | No | No | Yes | Manual or budget | No |
| Cursor / Grok Build | No | No | Yes | Manual or budget | No |
| Devin CLI | No | No | Yes | Manual or budget | No |
| Mistral Vibe | No | No | Yes | Manual or budget | No |
| Omi CLI | No | No | Yes | Manual or budget | No |
| Alysis Code | No | No | Yes | Manual or budget | No |
| Hermes Agent | No | No | Yes | Manual or budget | No |
| Nous Portal via Hermes | No | No | Yes | Manual or budget | No |
| Clixad | Yes | Yes | No | Manual or budget | No |
| Freecode | Manual only | No | Manual handoff | Manual or published schedule | No |
| Freebuff | Manual handoff | Manual handoff | Manual handoff | Task hours | No |
| Microsoft Copilot for Windows | Yes | No | No | Unknown; manual reading | Not recorded |
| Copilot Web | Yes | No | No | Unknown; manual reading | Not recorded |
| 8 chat presets | Yes | No | No | Provider or manual | Partial (HTTP paths tested) |
| Gemini CLI | Not present | Not present | Not present | — | — |

The eight chat presets are Ollama, FreeLLMAPI, LM Studio, OpenRouter, Google Gemini (API key), llama.cpp, vLLM and Custom OpenAI-compatible.

**Tiers.** **Supported** means a signed-in live check passed in this release. **Listed** means the adapter and its tests exist, but no live account check was possible; the generated matrix records the reason. Only supported connectors need a live date for 1.0.

**Reading the table:** "No" in Chat for Cline, Darce, Cursor, Devin, Vibe, Omi, Alysis, Hermes and Nous is an adapter limit: their headless mode is edit-only or unverified for review. The UI must say this and hide the role.

---

## 5. The plan

Work in this order. Phase 0 is a gate: it tells you which "done" claims are true. Phase 0.5 fixes what the gate finds before more work sits on top.

### Phase 0 — Prove the baseline (gate)

Goal: replace "tests pass" with "these signed-in runs pass".

1. **P0.1 Restart and refresh.** Start the new build; open a new MCP session; refresh Connectors; sign in to Kiro (`kiro-cli login`).
2. **P0.2 Clean the route orders.** In **Settings → Smart routing**, keep editing-only connectors out of the coordinator order. Keep them in the worker order.
3. **P0.3 Read-only matrix.** Run one short prompt per connector that must return `HONEYCOMB_SMOKE_OK`. Record connector, route, attempt route, run ID, result.
4. **P0.4 Edit matrix.** In a temporary project, run one harmless edit per edit-capable connector in **Edit in worktree**. Confirm the project is unchanged, the diff is correct, and apply and discard both work.
5. **P0.5 Lifecycle.** Run the cancellation, restart-recovery and overlap checks in [next-steps.md](./next-steps.md) section 2.
6. **P0.6 Visual pass.** Open every view and dialog at 100%, 150% and a narrow window. Take screenshots. Record defects. Do not fix them in this phase.
7. **P0.7 Storage check (ENG-8).** Build the packaged app, create a runtime run, restart it and recover it. Confirm `runtime.db` works outside the test runner.

**Deliverable:** `docs/live-verification.md` with the date, versions, run IDs and defects.  
**Exit:** every defect is listed with a severity; no release claim depends on an unrun check.

### Phase 0.5 — Fix and unblock

1. **CON-2** one capability source.
2. **CON-4** the Phase 0 defects, starting with edit-only execution, each with a regression test.

**Exit:** every defect marked "blocks support" is fixed or explicitly deferred, and the capability source is single and tested.

### Phase 1 — Finish the UI

Build the two designed surfaces first, then close the settings gaps.

1. **UI-1** Documents tab, following its plan.
2. **UI-2** live connector panel, following its plan.
3. **UI-3** and **UI-5** connector cards and MCP panel.
4. **UI-4** usage editor: windows, evidence and alerts (priorities 3 and 5).
5. **UI-6** and **UI-7** first-run checklist and accessibility pass.

**Exit:** a person who did not write the code completes the first-run journey, and every surface has a screenshot and a keyboard pass.

### Phase 2 — Connectors

1. **CON-1** publish the generated matrix and assign tiers.
2. **CON-3** setup coverage for every connector.
3. **CON-5** Gemini CLI, then **CON-6** one connector at a time.
4. **CON-7** write the Freebuff/Freecode decision.

**Exit:** every connector card has a role list and a setup path; every supported connector has a live check; every listed connector states its reason.

### Phase 3 — MCP

1. **MCP-1** client setups; verify Claude Code first.
2. **MCP-2** reviewed apply, with desktop approval and the commit result returned to the client.
3. **MCP-3** workers and queue in Settings, plus **ENG-9**.
4. **MCP-4** read-only usage and document tools after UI-1.
5. **MCP-5** protocol and security tests.

**Exit:** a delegate-run-review-apply loop works from Codex and at least one other verified host, and every worker can be seen and revoked.

### Phase 4 — Parity and data trust

1. **ENG-2** and **ENG-3** saved workflow quota parking and continuous checkpoints.
2. **ENG-6** and **ENG-7** usage identity, counters, resets, alerts and scale.
3. **ENG-4** then **ENG-5** graph gates, revisions, migration and cutover.
4. **ENG-1** route health cleanup.

**Exit:** workflows, graphs and usage keep their work across limits, restarts and route changes. Old records stay readable.

### Phase 5 — Release

1. **SEC-1** security and dependency review.
2. Choose signing and update policy. Buy or use a code-signing certificate; decide whether auto-update ships in 1.0.
3. Set version `0.1.0` → `1.0.0`, update the lockfile, and write release notes with known limits.
4. Install on a clean Windows machine. Check install, first run, connector setup, one edit and apply, one MCP run, upgrade and uninstall (app data kept).
5. Run the final checks: typecheck, full suite, build, packaging, a signed-in smoke run.
6. Publish the draft release after review.

**Exit:** the section 6 checklist is complete and recorded.

---

## 6. Definition of done for 1.0

Mark each item only with evidence.

**Function**

- [ ] A new user completes the nine-step journey in section 1.2.
- [ ] Chat and Code work in both modes with one connector.
- [ ] Two chats run at once; each keeps its own messages and Stop.
- [ ] An edit is reviewed, applied as one commit, kept and discarded.
- [ ] Continue with another connector works on a finished worktree.
- [ ] A checkpoint exports, imports and resumes where its worktree exists.
- [ ] A saved workflow runs, gates, revises and recovers after a restart.
- [ ] A saved workflow parks on quota and continues on a chosen route.
- [ ] A graph runs two agents with a dependency, one worktree and a gate.
- [ ] A graph execution is replayable by revision and deletable.
- [ ] Documents: create, rename, move, delete, search, edit, save, undo.
- [ ] Documents chat proposes a change; apply, discard and undo work.
- [ ] The connector panel shows truthful activity for desktop, workflow, graph and runtime runs.
- [ ] Every **supported** connector has a live-check date and run ID; every **listed** connector states why it is not supported.
- [ ] The visual pass record lists every screen with a date.
- [ ] MCP works from Codex and at least one other host.
- [ ] MCP apply requires desktop approval and returns the commit.
- [ ] Workers can be listed and revoked; queued runs can be cancelled.

**Trust and safety**

- [ ] No apply, merge or push without a user approval bound to a reviewed diff.
- [ ] A worktree that changed since review is refused and re-reviewed.
- [ ] No dead run is replayed after a restart; it is marked interrupted.
- [ ] Unknown usage stays unknown; estimates are labeled and never block work.
- [ ] A route is never `ready` only because it is saved.
- [ ] Secrets stay out of config files, transcripts, exports and tool arguments.
- [ ] The runtime listens on the local endpoint only and requires a token.
- [ ] The security and dependency review is complete and recorded.
- [ ] Factory reset clears app data and leaves project files and worktrees.

**Quality**

- [ ] `npm run typecheck` passes.
- [ ] The full `npm test` suite passes and the count is recorded.
- [ ] `npm run build` passes.
- [ ] A labeled test exists for every new behavior in this plan.
- [ ] Every view passes the keyboard, contrast and reduced-motion check.

**Release**

- [ ] `npm run dist:win` produces the installer and ZIP.
- [ ] The installer is signed, or its unsigned status is accepted in writing.
- [ ] A clean Windows machine installs and runs the app.
- [ ] README, MCP setup, usage docs and the connector matrix match the build.
- [ ] The release draft has checksums and known limits.
- [ ] Version 1.0.0 is set in `package.json` and the lockfile.

---

## 7. Decisions the owner must make

| # | Decision | Recommended choice |
| --- | --- | --- |
| 1 | Code signing | Buy or use a certificate before 1.0. An unsigned app shows a security warning that will lose users. |
| 2 | Auto-update | Ship without it in 1.0; add signed auto-update in 1.1. |
| 3 | Freebuff automation | Keep the manual handoff. There is no vendor-approved unattended interface. |
| 4 | Dynamic router in a granted fallback chain | Allow it only when the saved policy grants it, and label it. Today it is always skipped. |
| 5 | Claude Code usage bridge | Do not write a `statusLine` command into user settings by default. Offer it as an explicit opt-in later. |
| 6 | Gemini CLI | Add it after Phase 0. It is the largest gap between the catalog and the market. |
| 7 | Graph cutover | Keep the workflow editor until graph gates and revisions pass the legacy fixtures. |
| 8 | CodeArts and TRAE | Keep CodeArts as setup-only and TRAE excluded until a headless, signed-in path is verified. |
| 9 | Platform scope | Ship Windows 1.0. Treat macOS as a later project; do not claim it in the README. |
| 10 | Usage estimates | Keep them advisory. Do not block runs on an estimate. |

---

## 8. What not to build yet

- Cloud sync, accounts or team features. Honeycomb is a local tool.
- Automatic merge, push or worktree cleanup.
- A second provider engine for the terminal panel.
- Native session resume, live steering or provider child events for connectors that do not expose them.
- More connectors than can be live-checked in the same release.
- Rich documents, images or real-time collaboration in v1.
- A general agent graph tool bridge that lets agents change their own graph.

---

## 9. Checks to run

Run these from the repository root.

```
npm run typecheck
npm test
npm run build
npm run dist:win
```

Focused checks while working:

```
node --test test/run-service.test.mjs test/worktree.test.mjs
node --test test/runtime-routing.test.mjs test/mcp-server.test.mjs
node --test test/connector-quota.test.mjs test/reset-rules.test.mjs
```

Live checks need a signed-in account and a person. Record the connector version, the route, the run ID and the exact result. A fixture test is not a live check, and a live check does not prove account entitlement.

For every finished task, add the evidence link here or in the matching design document. An item without evidence stays open.
