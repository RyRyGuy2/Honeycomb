# Honeycomb dogfood bootstrap — progress ledger

Narrow bootstrap from `Honeycomb_Bootstrap_Plan.md`. This is local working state,
not a claim that the master plan is complete. All work stayed on `dev`; nothing was
pushed, merged into another branch, stashed, reset, or reverted.

## Baseline — 2026-11-30

- Branch `dev`, HEAD `02acd92`. Working tree had 19 tracked modifications from the
  owner (no untracked files). They were preserved.
- `npm run typecheck`: pass.
- `npm test`: 88 tests, 88 pass, 0 fail.
- Existing in-progress work: reviewed apply/merge with approval token and stale
  refresh, incremental `message` updates, per-model OpenCode limit fallback, and
  workflow attempt history.

## Completed slices

### 0. Baseline checkpoint — `a05fe05`

"Checkpoint reviewed apply, streaming and workflow timeline". The owner's
pre-existing edits interleave across `contracts.ts`, `main/index.ts` and
`renderer/app.ts`, so splitting them would have produced non-compiling commits.
They were committed together, explicitly, before new work. No owner work was
discarded.

### 1. P1 cross-provider continuation — `466f2c2`

"Continue a run with another connector in the same worktree".

- New `src/shared/continuation.ts`: bounded packet with instructions first,
  original goal, subtask, worktree/base, changed-file references, recorded tests,
  optional prior result marked untrusted, and the user's next brief. Each excerpt
  is bounded and the packet is capped.
- `Continue with…` on a finished run in Chats. The dialog picks connector, model
  and thinking level, edits the brief, toggles context, and previews the packet.
- `continue-run` verifies: source run finished, worktree recorded and existing,
  not applied/discarded/changing, same project, destination connector can edit.
  Re-reads the worktree diff before building the packet. Starts a new run in the
  same worktree with `continuedFrom` provenance, shown in the transcript.
- `runs.start` now rejects a shared worktree from another project and provenance
  pointing at a different worktree.
- Freebuff is excluded from continuation editing; its manual handoff remains.

Verification: `npm run typecheck` pass; `npm test` 95/95 pass, including 7 new
tests (packet ordering/bounds, omitted context, cross-project rejection, provenance,
mismatched worktree, applied worktree, bounded result).

### 2. P2 durable checkpoints — `1bd662d`

"Add durable checkpoints with Markdown handoff export and resume".

- `src/shared/checkpoints.ts`: versioned checkpoint model, redaction of common
  credential shapes, bounded import validation, Markdown export, and adaptation to
  the continuation packet.
- `src/service/checkpoints.ts`: atomic `checkpoints.json` in userData, serialized
  writes, corrupt files ignored, same-run upsert, 40-record cap,
  `markInterrupted()` on restart.
- Main saves on run start and terminal state, and debounces progress 4 s. Planner
  and workflow steps are excluded because they already have durable stores.
- **Recoverable checkpoints** in the Chats details sidebar: **Export handoff
  (.md)** through a save dialog, and **Resume checkpoint** reusing the Continue
  dialog and packet preview.
- `resume-checkpoint` requires the same project, an active/kept existing worktree,
  no running writer, and an editing-capable connector. It treats the worktree diff
  as authoritative and refuses when recorded changes disappeared.
- Observed rate-limit errors are recorded as `quota.observed`; unknown provider
  quota is never treated as unlimited.

Verification: `npm run typecheck` pass; `npm test` 101/101 pass, including 6 new
tests (state capture, blockers/limit, Markdown redaction, import validation,
store round-trip/interrupt/export, corrupt file).

### 3. P3 Build Honeycomb template — `247e49e`

"Add Build Honeycomb workflow templates".

- `builtinWorkflows()` in `src/shared/workflows.ts` uses only current schema
  fields: plan (Codex, read-only), implement (OpenCode, edit), optional Freebuff
  (chat), review (Codex, read-only), revision (OpenCode, edit), human gate with
  `maxRevisions: 2`. Two templates: with and without the Freebuff step.
- `workflow-templates` IPC is read-only. Templates appear under **Templates** in
  Workflows and are saved only when the owner chooses one.
- Per-step models/effort stay blank so the connector default applies; the
  description asks for a free OpenCode model when available.

Verification: `npm run typecheck` pass; `npm test` 102/102 pass, including a test
that both templates validate, planning/review are read-only, the worker edits, the
gate is human with two revisions, and Freebuff is optional.

### 4. Checkpoint import and quota warning

- `src/shared/checkpoints.ts` adds a `.json` envelope (`checkpointExportFile`,
  `parseCheckpointExport` with a 512 KB cap) and a `quotaRisk` field on the checkpoint,
  bounded and redacted like every other text field and exported in the Markdown handoff
  as a **Quota warning** section.
- `src/service/checkpoints.ts` adds `exportFile` and `importFile`, which re-imports the
  same run onto its existing record and keeps a different run that shares the id beside
  it under a new id.
- `export-checkpoint-json` and `import-checkpoint` go through the same save/open dialog
  and file permissions as the Markdown export; both count as mutations at the IPC
  boundary. `Chats → Recoverable checkpoints` gains **Export checkpoint (.json)** and
  **Import checkpoint…**, stays visible when the list is empty, and disables **Resume
  checkpoint** when the worktree is not on this machine.
- `quotaWarning` in `src/service/connector-quota.ts` reports the tightest applicable
  window at or below `QUOTA_WARNING_REMAINING` (15%). Main polls that once a minute for
  running plain turns, and on the crossing adds a transcript notice through the new
  `runs.notice`, a desktop notification, and a checkpoint marked with the risk. Unknown,
  stale and expired windows say nothing.

Verification: not run in the session that wrote this — `npm run typecheck` and
`npm test` still need to be run, and the checkpoint section has not been inspected in a
running window.

### 5. Parallel agent runs behind an explicit setting

- `src/shared/agent-runs.ts` adds `AgentRunSettings`, `DEFAULT_AGENT_RUN_SETTINGS` and
  `parseAgentRunSettings`. Missing, malformed or out-of-range values keep the one-turn
  default, and `MAX_PARALLEL_AGENT_RUNS` is 4.
- `createRunService` in `src/service/runs.ts` gains a `parallelRuns` getter. Only a
  request carrying `graphExecutionId` may use the raised limit; every other caller, and
  the per-connector limit for it, keeps the existing one. A graph agent that cannot be
  admitted waits in the existing bounded FIFO queue instead of failing, and a Code run
  still requires an idle service because it has no shared worktree yet.
- Main reads `userData/agent-runs.json`, passes the limit to the run service, and adds
  the read-only `agent-run-settings` and the mutation `save-agent-run-settings` IPC
  channels; factory reset removes the new file.
- `Settings → Agent runs` saves the limit (1–4) through `src/renderer/app.ts`. The
  agent graph inspector states that its own maximum can only lower this limit.

Verification: not run in the session that wrote this — `npm run typecheck` and
`npm test` still need to be run (five run-service tests and two settings tests were
added), and the Settings section and a live graph execution with two agents have not
been inspected.

## Final verification

- `npm run typecheck`: pass.
- `npm test`: 102 tests, 102 pass, 0 fail.
- `npm run build`: pass.
- Slices 4 and 5 add checkpoint, quota-warning, agent run limit and parallel
  admission tests after that run; re-run `npm run typecheck`, `npm test` and
  `npm run build` before the next slice.
- No secrets or private session data added to the repository. Checkpoints and
  exports live in userData or a user-chosen path.

## Definition of ready — status

| Item | Status |
| --- | --- |
| Open Honeycomb’s repo and detect connectors | Existing capability; not re-run live |
| Codex/OpenCode edits and follow-ups in a worktree | Existing tests pass |
| Review diff and commit/merge with approval | Existing apply tests pass |
| Stream and cancel without losing changes | Existing stream/cancel tests pass |
| Transfer a task across Codex and OpenCode | Implemented; covered by fixtures, not a live provider run |
| Human-present Freebuff handoff | Existing workflow handoff test passes; not run live |
| Export Markdown checkpoint without a model | Implemented and tested |
| Resume with a different provider and worktree | Implemented; packet/validation tested, handler not smoke-tested live |
| Run Build Honeycomb and approve/reject | Template validates; not run live |
| Typecheck, build and tests | Pass (102 tests) |

## Known gaps (explicit, not claimed as done)

- No live Codex/OpenCode/Freebuff smoke test was run. Live validation with real
  credentials and data sharing remains outstanding.
- The new dialogs and the checkpoint section were not visually inspected in a running
  Electron window.
- The quota warning covers plain Chat and Code runs only; Smart and workflow runs keep
  their own fallback and records.
- Checkpoint import accepts only file Honeycomb exported. An imported checkpoint whose
  worktree is not on this machine can be listed and exported, not resumed.
- Parallel agent runs were verified with fake connectors only. No graph execution with
  two real agents was run, and the new Settings section was not inspected.
- Graph Code agents still run one at a time: they have no shared worktree, so the run
  service keeps them exclusive even when the limit is raised.
- Smart and workflow runs, and every plain chat or code run, keep the one-run default.

## Next slice

Parallel Code agents in one graph: a graph Code agent has no leased worktree, so it
waits for the running turns to finish. Give a graph execution one worktree, chosen
explicitly, that its Code agents share through `worktreeId` in their requests; keep the
existing write lease, review and apply flow, and verify it with the fake-provider
harnesses before exposing it in the UI. Then run `npm run typecheck` and `npm test` for
this slice and inspect the Settings section in a running window. Keep each milestone
reviewed and merged separately.
