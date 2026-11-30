# Honeycomb dogfood bootstrap — progress ledger

This ledger tracks the narrow bootstrap described in `Honeycomb_Bootstrap_Plan.md`.
It is local working state, not a promise that the master plan is done.

## Baseline — 2026-11-30

- Branch: `dev`, HEAD `02acd92` ("Add workflow command copy button").
- Working tree: 19 tracked files modified, no untracked files. These were the
  owner's in-progress merge/apply, streaming, Smart quota and workflow-timeline
  changes. They were preserved and checkpointed in one commit (see below) because
  the edits interleave inside shared files (`contracts.ts`, `main/index.ts`,
  `renderer/app.ts`) and no smaller commit would compile.
- `npm run typecheck`: pass.
- `npm test`: 88 tests, 88 pass, 0 fail.
- Already present before this session:
  - `reviewApply` / `apply` with a review token, stale-review refresh, dirty and
    moved-branch checks, conflict reporting, and `applied` worktree state.
  - Incremental `message` events with `updatedAt`, live workflow step clock.
  - Per-model OpenCode free-usage-limit handling in Smart routing.
  - Workflow attempt history (`previousAttempts`, `order`, gate `feedback`).

## Baseline checkpoint commit

Preserved the owner's in-progress work as a checkpoint before new slices. No files
were reverted, stashed, or reset.

## Remaining bootstrap gaps at baseline

- P1: no cross-provider **Continue with…** action; a chat is locked to one provider.
- P2: no durable checkpoint service, Markdown handoff export, or resume flow.
- P3: no **Build Honeycomb** built-in workflow template.
- P0: run time limits are configurable in the run contract but not exposed in the
  Chats composer; tracked below as a known gap rather than a blocker.
