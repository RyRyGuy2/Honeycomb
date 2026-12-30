# Honeycomb: the plan for personal use

**Date:** 14 December 2026  
**Baseline:** branch `dev` at `8462c17`, plus uncommitted live-usage work and the untracked connector activity plan.  
**Purpose:** make Honeycomb a dependable, useful local workspace for its owner. This is a personal-use plan, not a public product launch. Preserve the broader backlog as a menu of useful work, and choose optional items according to actual use.

**Scope and priorities:** Core means needed for safe, reliable everyday use on the owner's Windows machine. When used means needed only if that feature, connector, or client is part of the owner's workflow. Optional means valuable but not a personal-v1 gate. No assumed connector accounts, paid services, second machine, or second MCP host are required. Decide the actual active set during the baseline check; an untested or unavailable integration remains explicitly unverified.

This plan does not replace the detailed designs. It points to them and adds the missing work.

Related documents:

| Document | Use |
| --- | --- |
| [design-order.md](./design-order.md) | Original milestones and verification rules. |
| [documents-tab-implementation-plan.md](./documents-tab-implementation-plan.md) | Detailed design for the Documents tab. Implemented 15 December 2026; fixture visual smoke passed, live chat and apply still open. |
| `docs/connector-activity-terminal-plan.md` | Detailed design for the live connector panel. Ready to build; no code exists yet. Not committed, so it is not linked. |
| [agent-graph-plan.md](./agent-graph-plan.md) | Graph phases 0–8. Phases 0–6 are in use; phase 7 is partial. |
| [routing-mcp-design.md](./routing-mcp-design.md), [routing-mcp-progress.md](./routing-mcp-progress.md) | Routing and MCP design and history. |
| [mcp-setup.md](./mcp-setup.md), [runtime.md](./runtime.md) | How the MCP adapter and durable runtime work. |
| [provider-account-terms.md](./provider-account-terms.md) | Vendor account terms for each connector and chat provider, with MCP and model-endpoint limits checked 15 December 2026. |
| [next-steps.md](./next-steps.md) | Live checks and small routing defects still open. |
| [usage-tracking-next-plan.md](./usage-tracking-next-plan.md) | Usage work in five priorities. |
| [continuous-workflows-progress.md](./continuous-workflows-progress.md) | Continuous Smart jobs and their known gaps. |
| [connector-matrix.md](./connector-matrix.md) | Connector role table generated from the single role registry (CON-1, CON-2). |
| [live-verification.md](./live-verification.md) | Dated record of checks run and checks still unverified. |
| [personal-operations.md](./personal-operations.md) | Data inventory, backup/restore, recovery, maintenance and diagnostics (PERS-1, PERS-2, PERS-4, PERS-7). |
| [security-review.md](./security-review.md), [privacy-data-flow.md](./privacy-data-flow.md) | Static security review and data-flow map (SEC-1, PERS-5). |

---

## 1. What the personal workspace is

Personal v1 is a local Windows desktop app that lets its owner direct coding agents from one place. Honeycomb finds configured tools, states what each one can do, and runs them for the owner's chosen tasks. Documents, workflows, graphs and MCP remain useful goals; their unused capabilities do not block a usable personal v1.

### 1.1 The four promises

1. **One workspace, many agents.** Chat, Code, Workflows, Agent graphs, Documents and external MCP clients use the same run service, provider adapters and Git worktree rules. A connector is configured once.
2. **Nothing changes the project without review.** An editing run works in its own Git worktree. The user sees the base commit, the files and the diff. Apply makes one local commit after an explicit approval. Honeycomb never merges, pushes or applies by itself.
3. **Accepted work is durable.** The background runtime keeps MCP work after the MCP client or the desktop window exits. A run that was interrupted is marked, never replayed. A stopped run keeps its worktree.
4. **Reports are honest.** Unknown quotas, models, account balances and tool activity stay unknown. Estimates are labeled. A connector is never shown as "ready" only because it appears in a list. No second CLI is started to make a panel look busy.

Honeycomb adds no account system and no analytics service. Prompts go only to the connector the user chooses.

### 1.2 The personal-use journey

On the owner's Windows machine, verify the steps that match the active workflow. Steps for unused features are optional. One working signed-in connector is enough for the core journey.

| Step | What the user does | Finished when |
| --- | --- | --- |
| 1 | Opens Honeycomb | The owner can find the project, connector status, recent work, and how to recover a run. A checklist is optional. |
| 2 | Adds a connector | The catalog shows install, sign-in, version, models, roles and known limits for that connector. **Refresh** reports the truth. |
| 3 | Chats | A question returns a streamed answer with visible tool activity and a Stop control. History survives a restart. |
| 4 | Code | A request in **Edit in worktree** shows the branch, worktree and per-file diff. Apply is offered only after review. |
| 5 | Workflows | A saved workflow runs its steps, pauses at its gate and keeps each attempt. |
| 6 | Agent graphs | Two agents run a dependency with a bounded result handoff. One review applies the shared worktree. |
| 7 | MCP, if used | The owner configures the chosen client, delegates a run, and reads the diff. |
| 8 | Usage | The tracker shows each connector's known windows, reset times and evidence. Unknown stays unknown. |
| 9 | Documents | The user creates a folder, edits Markdown, and asks a chat provider for a proposed change that is applied or discarded. |

### 1.3 The surfaces and their finished behavior

| Surface | Finished behavior | Done when |
| --- | --- | --- |
| **Chats** | Chat and Code modes, drafts, concurrent runs, follow-ups, bounded context, checkpoints, continue with another connector, worktree review and apply. | Two chats run at once; each keeps its messages and Stop; an edit is reviewed and applied or discarded. |
| **Workflows** | Saved workflows, planner, templates, human and judge gates, bounded revisions, continuous Smart jobs, recovery, quota parking. | A saved workflow survives a quota stop, a restart, and a gate rejection without losing work. |
| **Agent graphs** | Author, save, execute, inspect, replay and delete graphs. One shared worktree. Truthful capabilities. Native gates and bounded revisions. | A two-agent graph with a gate matches the legacy workflow gate behavior. |
| **Connectors** | Active connectors have truthful roles, models, setup, usage information and verification status. | Used roles have a live check; unverified roles are labeled. |
| **Usage** | Per-account pools, reported and estimated windows, reset rules, budgets, alerts, full history. | A user can explain any percentage from saved evidence, and no estimate blocks work. |
| **Documents** | Nested Markdown folders with `overview.md`, editor, search, per-document chat with apply/discard/undo. | The documents plan passes its own done criteria. |
| **Settings** | Smart routing, route order, commit attribution, agent runs, MCP clients and workers, factory reset. Usage budgets and readings live in the Usage view. | Every setting is reachable without editing a file in the app-data folder. |
| **Runtime and MCP** | Durable runs, plans, assignments, leases, workers, artifacts, reviewed apply and setup for chosen MCP hosts. | When used, a run survives client exit; apply requires desktop approval; the chosen host has a tested entry. |
| **Personal install** | A repeatable local build or installer, a known data location, backups and an upgrade/rollback procedure. | The owner can start, update and recover the app on their machine. Signing and publication are optional. |

---

## 2. What is finished

"Shipped" means the code exists and tests cover it. "Live" means a signed-in run was made on this machine. The two are not the same, and this table separates them. States: **Shipped** = code and tests exist. **Partial** = it works, but a known limit or live check is missing. **Missing** = planned, no code. **Not verified** = not run live on this machine.

| Area | State | What works now | Evidence | Not verified |
| --- | --- | --- | --- | --- |
| Desktop shell | Shipped | Electron window, typed preload bridge, frame-origin IPC checks, app asset protocol, project picker, factory reset. | `src/main/index.ts`, `src/main/preload.cts`, `test/factory-reset.test.mjs` | — |
| Chats | Shipped | Chat and Code modes, model and thinking choice, 5–30 minute limits, streaming, Stop, follow-ups with bounded context, saved history, drafts. | `src/renderer/app.ts`, `src/service/runs.ts`, `test/chat.test.mjs` | Long live sessions with each connector. |
| Concurrent chats | Shipped | Independent chats, scoped events, per-chat Stop, sidebar running and unread marks, 1–4 turn limit. | [concurrent-chats-plan.md](./concurrent-chats-plan.md), `test/run-service.test.mjs` | With real connectors at a raised limit. |
| Editing in worktrees | Shipped | Branch and worktree per edit run, per-file diff, review token, apply as one local commit, keep or discard, leases, stale-review protection. | `src/service/worktree.ts`, `test/worktree.test.mjs` | Edit runs for most edit-only connectors. |
| Continuation and checkpoints | Shipped | Bounded task packet, **Continue with…**, checkpoint export (`.md` and `.json`), import, resume checks, quota warning at 15%. | `src/shared/continuation.ts`, `src/shared/checkpoints.ts`, `test/continuation.test.mjs`, `test/checkpoint.test.mjs` | Cross-machine resume is refused by design: an imported checkpoint is read only until its worktree exists here. Live resume with a real worker. |
| Smart routing | Shipped | Saved route order, fallback modes, billing filter, quota pools, failure classes, automatic rotation, parking, durable handoff. | `src/shared/model-routes.ts`, `src/service/route-handoff.ts`, `test/route-selection.test.mjs` | The route editor was never seen in a running window. |
| Saved workflows | Shipped | List, planner, templates, steps, gates, revisions, step inputs, attempts, recovery, run outline, Freebuff handoff, quota parking with **Continue on another route** at a safe boundary. | `src/service/workflow-runner.ts`, `test/workflow.test.mjs`, `test/workflow-recovery.test.mjs`, `test/workflow-parking.test.mjs` | Live connector parking and continuation. |
| Continuous Smart jobs | Shipped | Versioned job, milestones, acceptance, budgets, review before completion, stop and resume, no replay, checkpoint export and resume with milestone state. | `src/shared/continuous.ts`, `src/shared/checkpoints.ts`, `test/continuous-workflow.test.mjs`, `test/continuous-checkpoint.test.mjs`, `test/continuous-adopt.test.mjs` | Real worktree resume. |
| Agent graphs | Shipped through phase 6 | Canvas, add/move/connect/delete, undo, layout, templates, validation, execution, shared worktree, live changes, delegation limits, capabilities, replay, outline, delete. | `src/service/agent-graph-execution.ts`, `test/agent-graph-execution.test.mjs`, `test/graph-*.test.mjs` | Graph-native gates, cutover, historical run migration, two real agents live. |
| CLI connectors | Shipped, uneven coverage | 20 adapters; detection; managed installs; quick setup; model lists for Codex, OpenCode, Claude, Kilo and others; read-only and edit paths; path overrides; one role registry drives editing, graph and free-agent rules. | `src/providers/*`, `src/shared/connector-roles.ts`, [connector-matrix.md](./connector-matrix.md), `test/connectors.test.mjs`, `test/connector-discovery.test.mjs`, `test/connector-roles.test.mjs` | Live runs for most connectors; edit runs for edit-only connectors. |
| Chat connections | Shipped | Ollama, FreeLLMAPI, LM Studio, OpenRouter, Google Gemini (API key), llama.cpp, vLLM, custom OpenAI-compatible; encrypted keys; model discovery; test prompt; follow-ups. | `src/providers/http-chat.ts`, `src/service/chat-profiles.ts`, `test/http-chat.test.mjs` | Tool activity is not shown because these APIs do not report it. |
| Freebuff and Freecode | Shipped as manual handoffs | Right-side Freebuff terminal panel, sessions, prompt copy, reply matching, timer; Freecode external terminal handoff. | `src/service/freebuff-session.ts`, `src/renderer/smart.ts`, `test/freebuff-matcher.test.mjs` | No automation by design; no reply import for Freecode. |
| Usage tracker | Shipped core, partial live data | JSONL journal, budgets, manual readings, activity, CSV, reset rules, OpenCode learning, Codex and OpenCode Go readers, Antigravity reader (in progress). | `src/shared/usage-journal.ts`, `src/service/usage-*.ts`, `test/usage-*.test.mjs` | Account identity, per-request accounting, reset editor, alerts, large-history scale. |
| MCP runtime | Shipped | Durable SQLite store, runs, plans, assignments, attempts, leases, workers, artifacts, recovery, authenticated local IPC, desktop start and restart, route health expiry and `checkedAt`, run `access` enforcement, `wait_run`, persisted runtime worktrees and reviewed-apply requests with desktop approval in the run dialog. | `src/runtime/*`, `test/runtime.test.mjs`, `test/runtime-routing.test.mjs`, `test/route-health.test.mjs`, `test/runtime-apply.test.mjs`, [live-verification.md](./live-verification.md) | Full packaged desktop run; load beyond test sizes; visual check of the desktop apply approval view. |
| MCP adapter | Shipped | Stdio and localhost HTTP servers with the same 19 tools: route list, project scoping, durable start with `access`, one-call `delegate_task`, `wait_run`, `list_runs`, run read and diff, reviewed apply (`request_apply`, `get_apply`, `withdraw_apply`; approval in the desktop), cancel, worker claim, submit and worker pull or delegation. | `src/mcp/tools.ts`, `src/mcp/server.ts`, `test/mcp-server.test.mjs`, `test/mcp-http.test.mjs`, `test/mcp-delegation.test.mjs`, `test/mcp-worker.test.mjs`, `test/work-as-worker.test.mjs` | Claude Code setup; live Freebuff delegation; worker management UI; visual check of the desktop apply approval view. |
| Documents tab | Shipped (tests), fixture visual check | Project-local `Documents` folder with nested folders and `.md` files, `overview.md` lifecycle, atomic saves with external-change guard, rename/move/delete, search, per-document chat proposals with apply/discard/undo, IPC and renderer view. | [documents-tab-implementation-plan.md](./documents-tab-implementation-plan.md), `src/shared/documents.ts`, `src/service/document-store.ts`, `src/service/document-chat.ts`, `src/renderer/documents-view.ts`, `test/document-store.test.mjs`, `test/document-chat.test.mjs` | Live document chat and apply; chat history and undo are in memory only. |
| Connector activity panel | Missing | Only the Freebuff panel exists. Detailed plan is ready locally but is not committed. | `docs/connector-activity-terminal-plan.md` | Everything. |
| Windows release | Shipped, unsigned | `electron-builder` NSIS installer and ZIP, draft GitHub release workflow, version check, checksums. | `electron-builder.yml`, `.github/workflows/` | Code signing, auto-update, clean-machine install. |

**Recorded checks:** the repository has 62 test files. On 15 December 2026 `npm run typecheck`, `npm run build` and `node --test` passed, with 537 tests passing and 0 failing ([live-verification.md](./live-verification.md)). Earlier records are in [routing-mcp-progress.md](./routing-mcp-progress.md). Run `npm test` for a current number before a release.

---

## 3. What still needs finishing

Each item has an ID, a rough size (S under a day, M one to three days, L over a week) and a done test. These are candidate capabilities, not universal release gates. Section 5 assigns the order and conditions for personal use. Where a row says every connector or host, apply it to the active set first; broader coverage is optional. Keep existing IDs so related documents remain useful.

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
| CON-1 | **Live verification and capability status.** Record a live check for each active connector role, and mark unavailable or untested roles unverified. | Most adapters are proven by fixtures only. Edit-only execution is the largest correctness gap. | Active roles have a dated result and run ID; unverified roles have a reason when known. A generated matrix is optional. | L |
| CON-2 | **Capability truth in one place.** `src/shared/editing.ts`, `free-agents.ts` and `graph-capabilities.ts` each hold part of the answer. | Three lists can drift, and then the UI promises what the adapter refuses. | One module owns roles; the others derive from it; a test compares every connector. | S |
| CON-3 | **Setup for every connector.** Install, sign in, refresh, test, model choice and limits in one card, including native installers and npm/uv paths. | Quick setup covers only some providers. | Every catalog entry has a setup path and a detection result; a missing native installer has a clear guide. | M |
| CON-4 | **Fix what live checks find.** Expect defects in edit-only connectors, Freebuff reply matching, Antigravity, GitHub Copilot CLI and model lists. | No amount of UI work helps if a run fails. | Each defect has a regression test. | M |
| CON-5 | **Add Gemini CLI.** The design doc left it open; it is the largest free CLI missing from the catalog. | Google Gemini is available only as an HTTP chat profile today. | Adapter, discovery, setup, read-only review, model choice and tests; live check recorded. | M |
| CON-6 | **Next connectors, one at a time.** Candidates: Amp, Goose, Qwen Code, Aider, Crush, Factory Droid; Codebuff is paid; CodeArts needs account keys; TRAE and Zed stay excluded. | Growth should follow evidence, not a long list. | Each added connector passes the same matrix and setup rules. | M each |
| CON-7 | **Freebuff and Freecode decision.** Keep manual, or add an embedded handoff. | Manual is safe and works; an adapter has no vendor support. | A written decision; the UI matches it; no hidden automation. | S |

### 3.3 MCP

| ID | Work | Why it matters | Done when | Size |
| --- | --- | --- | --- | --- |
| MCP-1 | **Client setup for Codex, Claude Code, Cursor, VS Code and Claude Desktop.** Generalize `src/shared/mcp-setup.ts`; copy command and copy JSON for each. | Only Codex has a setup path. Claude Code is documented but not verified. | Each host has a tested setup action, a manual copy path and a written check date. | M |
| MCP-2 | **Reviewed apply from MCP.** *(Implemented: tests in `test/runtime-apply.test.mjs` and `test/mcp-delegation.test.mjs`; live Freebuff and desktop visual checks remain open.)* A tool requests an apply; the desktop shows the diff and approval; the runtime applies and returns the commit. | MCP can read a diff but cannot finish the loop, so users fall back to the desktop. | No apply happens without a desktop approval; stale review is refused; the result is returned to the client. | L |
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

### 3.5 Personal reliability and everyday use

These are additions to the existing backlog, not claims about implemented behavior. Core items are gates in section 6; when-used items apply to the chosen features.

| ID | Priority | Work | Done when |
| --- | --- | --- | --- |
| PERS-1 | Core | **Data inventory and backup.** Identify the actual app-data and runtime locations, projects, chats, settings, workflows, graphs, documents, usage journal, database and worktrees. Provide a repeatable backup, with a consistent SQLite snapshot or the runtime stopped; specify what is included, excluded and sensitive. | A dated backup can be verified and restored to an isolated location without overwriting current data. Existing per-store backups are accounted for. |
| PERS-2 | Core | **Restore, upgrade and rollback.** Define schema and settings migration, compatibility, pre-upgrade backup and recovery. Worktrees depend on their Git repositories, paths and branch metadata; encrypted credentials may be tied to a Windows account or machine. | Restore a populated backup, verify representative records, and document how to reconnect projects, repair worktree references and reauthenticate. Test an upgrade; allow rollback only where data compatibility is verified, otherwise restore the pre-upgrade backup. |
| PERS-3 | Core | **Failure and recovery.** Cover disk full, corrupt or partially written data, missing/moved projects or worktrees, interrupted processes, timeouts, network loss and expired sign-in. Never replay interrupted edits automatically. | The owner sees what happened, what was preserved and the next action; high-risk cases have tests or recorded manual checks. A failed write does not silently replace valid data. |
| PERS-4 | Core | **Personal diagnostics.** Provide an on-demand local status view or export: app/runtime versions, paths, connector detection and versions, active runs, recent errors and recovery hints. | The owner can inspect what is included before sharing. Redact secrets and sensitive paths where feasible; prompts, output and project contents are excluded by default. Nothing is uploaded automatically. |
| PERS-5 | Core | **Privacy and local security.** Map data sent to each chosen connector, local transcript and artifact retention, credentials, logs, runtime token access and project boundaries. Review untrusted provider output, prompt injection, path traversal and dependency risks. | Record controls and residual risks; test critical boundaries and redaction. Explain that connectors and their tools may access or transmit project data as authorized, and provide deletion/retention controls or documented manual steps. |
| PERS-6 | Core | **Daily operations.** Make it easy to locate recent projects and runs, see running/failed/interrupted work, stop or resume where supported, open the worktree and diff, and recover an abandoned run. | A run can be found by project and status after restart, its next action is clear, and a worktree is never removed automatically. A documented manual route is acceptable until a UI exists. |
| PERS-7 | Core | **Personal setup and maintenance.** Record Windows and architecture actually used, prerequisites and versions, app/data paths, local build/start/update commands, connector login, offline limitations, storage use and uninstall behavior. | The owner can rebuild and run the app, identify where data lives, update safely and restore from backup using the notes. No clean second machine is required. |
| PERS-8 | When used | **Costs, quotas and control.** Make known limits, billing mode, evidence, resets, configured budgets, selected route and fallback visible; retain unknowns and label estimates. | An active connector's route and quota evidence are understandable; explicit budget policies behave as configured and estimates alone never block a run. Avoid claiming providers enforce an app-side budget. |
| PERS-9 | When used | **Worktree review and cleanup.** Show the base, branch, changed and untracked files, diff and relevant conflicts; provide keep, discard and explicit cleanup with confirmation. | Apply requires approval bound to the current reviewed diff; stale reviews fail. The owner can identify and safely remove an abandoned worktree without deleting a project or unreviewed work by accident. |
| PERS-10 | When used | **Usability for the owner's routine.** Check the views actually used for keyboard access, readable contrast, focus, scaling, narrow windows, long paths, useful errors and persisted layout. | A short recorded pass covers active views and fixes defects that interfere with the owner's work. Broader accessibility and screen coverage remain useful optional work. |
| PERS-11 | Optional | **Personal productivity.** Consider search across runs, pinned projects and prompts, reusable templates, notifications, shortcuts, export, retention and disk usage, and a quick way to reopen context. | Implement only selected pain points, with a clear use case and a check that saved context and privacy settings survive restart. |
| PERS-12 | When used | **Local and offline behavior.** Identify which features require network access, a signed-in CLI, a running local model, or the background runtime; show failure and recovery clearly. | The owner's chosen local route can be tested without network if its provider supports that; network-dependent routes fail clearly and do not misrepresent readiness. |

---

## 4. Connector matrix

Roles use the current adapters, not vendor claims. "Live" is a signed-in run on this machine.

This table is a snapshot of adapter roles on 14 December 2026, not proof of a current live run. [connector-matrix.md](./connector-matrix.md) now holds the adapter role table generated from the single registry. Record active-connector live results in [live-verification.md](./live-verification.md). On 15 December 2026 no live connector run was made, so the matrix marks every row unverified.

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
| 8 chat presets | Yes | No | No | Provider or manual | Partial (HTTP paths tested) |
| Gemini CLI | Not present | Not present | Not present | — | — |

The eight chat presets are Ollama, FreeLLMAPI, LM Studio, OpenRouter, Google Gemini (API key), llama.cpp, vLLM and Custom OpenAI-compatible.

**Status.** **Verified** means the relevant role passed on this machine, with a date, version and run ID, using sign-in where required. **Unverified** means it has not passed that check, including unavailable accounts and adapter-only coverage; record why when known. Select the active connectors first. No account or live check is required for integrations the owner does not use.

**Reading the table:** "No" in Chat for Cline, Darce, Cursor, Devin, Vibe, Omi, Alysis, Hermes and Nous is an adapter limit: their headless mode is edit-only or unverified for review. The UI must say this and hide the role.

---

## 5. The personal-use plan

Work in this order for core needs. Within a phase, fix anything that prevents the next real task before adding polish. Features marked when used are gates only after the owner chooses them; optional work stays in the backlog. Keep a short dated record of checks, failures and decisions in `docs/live-verification.md` when it is created, without recording secrets or private prompts.

### Phase 0 — Establish the actual baseline

1. Write down the projects, connectors, models, MCP clients and features actually used or wanted. Mark each connector role verified, unverified or unavailable. Do not assume an account is installed or signed in; sign in only where available and wanted.
2. Record the app and connector versions, how to start the app, app-data and runtime locations, and the current Git state. Preserve the uncommitted usage work and the locally untracked connector activity plan. Commit or otherwise preserve that plan before relying on it from a different checkout.
3. Refresh connector detection and route settings. For each active connector, run a short read-only smoke check only if that role is supported. For each active edit-capable connector, use a temporary Git project to check a harmless edit, diff, apply and discard. Record date, version, route, run ID and result; unavailable checks stay unverified.
4. Check stop, restart, interrupted-run recovery and overlapping runs for the paths actually used. Check the packaged runtime database if using a packaged build or durable MCP.
5. Inspect the views used at normal scaling and one constrained window size; record usability problems. Run the applicable checks in section 9.

**Exit:** the owner has a recorded active set, known working paths and a prioritized list of defects. Unavailable integrations do not block progress.

### Phase 1 — Protect work and unblock daily use

1. Fix baseline defects that risk data, change isolation, recovery or ordinary use. Do CON-2 where capability lists can misroute active work; add focused regression coverage for real failures.
2. Complete PERS-1 and PERS-2: inventory data, create and verify a consistent backup, restore it in isolation, and document upgrade and rollback. Account for database consistency, project/worktree dependencies and credentials that may not transfer.
3. Complete PERS-3, PERS-4, PERS-5, PERS-6 and PERS-7: recover from important failures, inspect local diagnostics, document data sharing and security boundaries, find recent work, and maintain the local install.
4. Check PERS-9 for any editing route and PERS-10 for the views used. Keep apply bound to a reviewed diff and worktrees until the owner explicitly chooses cleanup.

**Exit:** the owner can complete a real chat and, if used, a reviewed edit; locate and recover work after interruption; and restore representative data from a verified backup.

### Phase 2 — Make the chosen workflows comfortable

Select work by actual use rather than completing every row:

1. **Activity and visibility:** UI-2 for the live panel, ENG-9 for runtime run identity, and PERS-11 for selected shortcuts, search, notifications or templates. Existing supported event detail must remain truthful; do not launch a second CLI to simulate activity.
2. **Connectors and costs:** CON-1 through CON-4 for active connectors, UI-3 for useful capability/setup details, UI-4, ENG-6 and ENG-7 for the usage information actually needed, and PERS-8/PERS-12 for costs and local/offline behavior. CON-5 and CON-6 are optional additions chosen for a real need. Record unavailable integrations as unverified.
3. **Documents:** UI-1 if the owner wants a document workspace. Follow its detailed plan and protect dirty edits and external changes.
4. **Workflows and graphs:** ENG-2 and ENG-3 if saved workflows or continuous jobs are used; ENG-4 and ENG-5 if graph gates and cutover are needed. Preserve old records and keep the workflow editor until parity is demonstrated.
5. **MCP:** MCP-1 for the chosen host, MCP-2 for reviewed apply if desired, MCP-3 and ENG-9 for any workers used, and MCP-5 for the active security boundaries. MCP-4 follows UI-1 only if document access is wanted. A second client is optional.

**Exit:** each selected feature has a recorded end-to-end check appropriate to its use. Unselected features remain open without blocking core personal v1.

### Phase 3 — Maintain and extend

1. Repeat backup/restore, upgrade and active-connector smoke checks after changes that could affect them. Review actual disk use and retention.
2. Complete remaining useful items from sections 3.1–3.5 when they solve a real problem. Keep estimates advisory, capability claims truthful and recovery paths documented.
3. Use a local build or unsigned installer as preferred. Packaging, signing, public release notes, automated updates, a second machine and marketplace coverage are optional. If public distribution is later desired, make a separate release plan.

**Exit:** there is no permanent finish line; the personal-v1 checklist below is the milestone for a dependable setup.

---

## 6. Personal-v1 checklist

Mark items with dated evidence. For a when-used item, record either the check or that the feature is not currently used; do not treat an untested capability as verified.

**Core daily use**

- [ ] The active projects and connectors are recorded; at least one chosen connector is live-checked, with its supported roles and limits.
- [ ] A chat streams, stops, and retains history through restart; errors explain a useful next step.
- [ ] The owner can find recent work, distinguish active, failed and interrupted runs, and locate preserved artifacts.
- [ ] Important data and locations are inventoried; a consistent backup has been verified and restored in isolation. (15 Dec 2026: inventory, backup and isolated-restore scripts and tests exist; the check used temporary fixture data only, so the populated-data restore is still open.)
- [ ] An upgrade and the applicable rollback or restore procedure are recorded and checked against populated data.
- [ ] Missing files, corrupt data, disk-full conditions, expired login, network loss and interruption have documented recovery paths; high-risk cases are exercised.
- [ ] Diagnostics are locally available, reviewable and redacted before any sharing; nothing is automatically uploaded. (15 Dec 2026: local export script with redaction tests exists in [personal-operations.md](./personal-operations.md); owner review of real output is open.)
- [ ] Data sent to active connectors, local retention, credentials and runtime access are understood; critical security boundaries and accepted risks are recorded. (15 Dec 2026: [security-review.md](./security-review.md) and [privacy-data-flow.md](./privacy-data-flow.md) record the static review; owner review is open.)
- [ ] The owner can build, start and maintain the app on the intended Windows machine, and knows where its data is stored. (15 Dec 2026: data paths and maintenance steps are in [personal-operations.md](./personal-operations.md); the development build passes; starting the desktop window was not rechecked.)
- [x] Typecheck, relevant tests and build pass, or failures and their impact are recorded. (15 Dec 2026: `npm run typecheck`, `npm run build` and 537 tests passed; see [live-verification.md](./live-verification.md).)

**When used**

- [ ] An edit runs in an isolated worktree; the owner can review the current diff, apply with approval, keep or discard it, and recover or explicitly clean up the worktree. Stale review is refused.
- [ ] Concurrent chats keep their own messages, state and Stop controls.
- [ ] Chosen connectors show honest status; unavailable or untested roles are marked unverified. Unknown usage stays unknown and estimates do not block work.
- [ ] Chosen saved workflows, continuous jobs and graphs retain work through the limits and restarts they claim to support; gates and revisions are checked where used. (15 Dec 2026: saved-workflow quota parking and continuous checkpoints have automated tests; the fixture desktop check passed, but live continuation is still open.)
- [ ] Documents protect dirty edits and external changes; proposed changes can be applied, discarded and undone. (15 Dec 2026: store, chat and IPC tests pass; the fixture desktop check passed, but live document chat and apply are still open.)
- [ ] The activity panel shows only available events for the active run and clearly identifies unsupported detail.
- [ ] The chosen MCP host can delegate, inspect and cancel a run. If reviewed apply is used, desktop approval is required and stale review is refused.
- [ ] Workers in use can be identified and revoked; queued work can be inspected and cancelled.
- [ ] Local or offline routes and their dependencies behave as documented.
- [ ] Active views are usable at the owner's normal settings, including keyboard and scaling needs.

---

## 7. Personal decisions and defaults

These are recommendations, not assumed choices. Record the owner's actual selections as they become known.

| Decision | Personal-use default |
| --- | --- |
| Active connectors, models and MCP hosts | Select only those the owner wants; verify the used roles and record unavailable integrations as unverified. |
| Local installation | Use the existing development build or an unsigned local installer. Signing, publication and auto-update are optional. |
| Backups | Keep a verified local backup and, if the owner wants protection from machine loss, another owner-controlled copy. Treat backup contents as sensitive. |
| Credentials | Prefer existing OS-protected storage and connector sign-in. Document whether a restored setup needs reauthentication; do not promise credentials are portable. |
| Freebuff and Freecode | Keep manual handoffs until the owner wants and verifies a different approach. |
| Fallback routing | Allow only routes granted by saved policy; label dynamic routing and costs. |
| Usage estimates | Keep estimates advisory and separate from explicitly configured budget policies. |
| Graph cutover | Keep the existing workflow editor until the owner needs cutover and graph gates and revisions pass parity checks. |
| Platform | Focus on the owner's Windows machine. Other operating systems and clean-machine qualification are optional. |
| Gemini CLI and other additions | Add a connector when it serves a real workflow, then verify its used roles. |

---

## 8. Keep out of the core milestone

These can be reconsidered if the owner wants them:

- Public launch, code-signing purchase, a release service, automatic updates, marketplace coverage and support for other users.
- Cloud sync, accounts or team features.
- Automatic merge, push or worktree cleanup.
- A second provider engine for the activity panel.
- Native session resume, live steering or provider events for connectors that do not expose them.
- New connectors or MCP hosts solely to expand a catalog.
- Rich documents, images or real-time collaboration.
- A general agent graph tool bridge that lets agents change their own graph.

---

## 9. Checks to run

Run from the repository root when relevant. The full test command builds first; packaging is optional for a local development install.

```sh
npm run typecheck
npm test
npm run build
# If using an installer:
npm run dist:win
```

Focused checks while working:

```sh
node --test test/run-service.test.mjs test/worktree.test.mjs
node --test test/runtime-routing.test.mjs test/mcp-server.test.mjs
node --test test/connector-quota.test.mjs test/reset-rules.test.mjs
```

Live checks need the relevant installed and signed-in connector. Record its version, role, route, run ID and result, without secrets or private prompts. A fixture test is not a live check; an unavailable check remains unverified. Record backup, restore and upgrade results separately, including what was excluded and any reauthentication or worktree repair required.

---

## 10. Progress record — 15 December 2026

Work done on branch `dev` on top of `cd09ff7`. Full checks and limits are in [live-verification.md](./live-verification.md). `npm run typecheck`, `npm run build` and `node --test` passed: 537 tests passed, 0 failed (62 test files). A fixture desktop pass checked the Documents tab, the parked route picker and the continuous resume dialog; the defects it found were fixed and are listed in [live-verification.md](./live-verification.md).

| Item | Result | Evidence | Still unverified |
| --- | --- | --- | --- |
| UI-1 Documents tab | Built to the detailed plan: tree, overviews, atomic saves with external-change guard, search, per-document chat proposals with apply/discard/undo, IPC and renderer view. | `src/shared/documents.ts`, `src/service/document-store.ts`, `src/service/document-chat.ts`, `src/renderer/documents-view.ts`, `test/document-store.test.mjs`, `test/document-chat.test.mjs` | Live document chat and apply; in-memory chat history and undo. |
| CON-2 Capability truth | One registry owns connector roles; `editing.ts`, `free-agents.ts`, `graph-capabilities.ts` and `connectors` derivation use it. | `src/shared/connector-roles.ts`, `test/connector-roles.test.mjs` | — |
| CON-1 Capability matrix (partial) | Generated adapter role table; every live check marked unverified until a dated signed-in run exists. | [connector-matrix.md](./connector-matrix.md) | Live role checks for the active connectors. |
| ENG-1 Route health | Expired `route_health` rows are deleted on read and write; `checkedAt` is persisted and exposed in route views and `list_routes`. | `src/runtime/store.ts`, `src/runtime/service.ts`, `src/mcp/server.ts`, `test/route-health.test.mjs`, [mcp-setup.md](./mcp-setup.md), [runtime.md](./runtime.md) | — |
| ENG-2 Saved workflow parking | Quota failure parks the step at a safe boundary, keeps the worktree and waits; desktop shows **Continue on another route**. | `src/service/workflow-runner.ts`, `src/main/index.ts`, `src/renderer/app.ts`, `test/workflow-parking.test.mjs` | Live quota park and continuation. |
| ENG-3 Continuous checkpoints | Continuous jobs create checkpoint records; export/import/resume keeps milestone state and does not replay completed milestones. | `src/shared/checkpoints.ts`, `src/service/checkpoints.ts`, `src/service/smart-workflow.ts`, `src/main/index.ts`, `test/continuous-checkpoint.test.mjs`, `test/continuous-adopt.test.mjs` | Real worktree resume. |
| ENG-8 Storage check | Packaged Electron 45.5.0 binary (Node v24.22.3) created, reopened and reconciled `runtime.db` with `node:sqlite`; expected experimental warning recorded. | [live-verification.md](./live-verification.md) | Full packaged desktop and runtime launch; load beyond test sizes. |
| PERS-1, PERS-2, PERS-4, PERS-7 | Data inventory, backup/verify/isolated-restore scripts, local diagnostics export with redaction, operations and maintenance notes. | `scripts/personal-backup.mjs`, `scripts/personal-diagnostics.mjs`, [personal-operations.md](./personal-operations.md), `test/personal-ops.test.mjs` | Run against populated `%APPDATA%\Honeycomb`; upgrade test; Windows account or machine change; worktree repair; disk-full and corruption cases. |
| SEC-1, PERS-5 | Static security review and privacy data-flow map with dependency and license inventory. | [security-review.md](./security-review.md), [privacy-data-flow.md](./privacy-data-flow.md) | Follow-up actions listed in the review; dynamic testing was not done. |
| PERS-3, PERS-6 | Failure and recovery paths, daily operations, and backup/restore steps documented from the code. | [personal-operations.md](./personal-operations.md) | High-risk failure cases still need recorded manual checks on real data. |

Open backlog after this pass: UI-2 to UI-7 (live connector panel, catalog cards, usage editor, MCP panel, first-run checklist, visual/accessibility pass); the live part of CON-1; CON-3 to CON-6; MCP-1 to MCP-5; ENG-4 to ENG-7 and ENG-9; PERS-8, PERS-11 and PERS-12; the remaining failures discovered by real connector checks.

Next action for personal v1: complete Phase 0 with the owner's real active set, run the live smoke checks and the UI inspection, and run a real backup/verify/isolated restore. Unselected Phase 2 and Phase 3 items stay optional.
