# Honeycomb ranked routing and MCP: how to finish

This is the handoff for branch `codex/ranked-model-routing-mcp`. It says what is committed,
what has never been run, and how to finish the plan. The running log is
`docs/routing-mcp-progress.md`; the design record is `docs/routing-mcp-design.md`.

## 1. State of the branch

- Base: `41939ff` on `dev`. The branch is merged into `dev` on 2026-12-10, together with
  `codex/usage-tracking-review` and the graph-replay test fix. On `dev`, `npm run typecheck`
  passes and `npm test` passes with 381 tests and 0 failures.
- Commits on this branch, oldest first:

| Hash | Commit | Verified by execution? |
|------|--------|------------------------|
| d8eb06f | docs: record routing and MCP implementation baseline | Docs only |
| 65e1888 | feat: define versioned model routes and routing policies | NOT RUN |
| 9b648f6 | feat: build a provider and model route registry | NOT RUN |
| 1413855 | feat: explain deterministic ranked route selection | NOT RUN |
| f31651e | fix: use explicit ternaries for optional route fields | NOT RUN |
| 81cf02b | feat: classify route failures and bounded retries | NOT RUN |

Plus the commit that adds this file.

The "NOT RUN" cells above describe the branch as it was handed over. Every code commit is now
compiled and run, and the tests pass.

Done since the handover: 05 (policy persistence), 06 (routes and quota pools), 08 (the failure
decision is wired into the worker loop), and the saved policy order now drives worker and
coordinator selection. Not done: 02 (needs the original failing log), 09, 12 to 24. The MCP
server still needs a dependency approval, and the desktop UI still needs the app running.

## 2. First: verify what exists (needs a shell or CI)

From the repository root, in PowerShell:

    git checkout codex/ranked-model-routing-mcp
    git status --short
    npm.cmd ci
    npm.cmd run typecheck
    npm.cmd test
    git diff --check origin/dev...HEAD

What each step tells you:

- `git status --short` must print nothing. If it does not, stop and read the changes.
- `npm.cmd ci` installs the locked dependencies. A failure here is environmental.
- `npm.cmd run typecheck` compiles everything under `src/`. The new files most likely to
  have errors are `src/shared/model-routes.ts` (narrowing of the connector field in
  `parseModelRoute`), `src/shared/routing-policy.ts`, `src/service/route-registry.ts`,
  `src/service/route-selection.ts`, and `src/shared/route-failures.ts` (the switch must cover
  all seven `FailureClass` values).
- `npm.cmd test` runs the build, then `node --test`. The new tests import from `dist/`, so they
  only run if the build succeeds. Expect the two baseline failures in section 3 to remain
  until fixed, and the new test files to pass if the code matches its tests.
- `git diff --check` reports whitespace errors only.

Record the result in `docs/routing-mcp-progress.md`: the commit tested, the pass and fail
counts, and the names of failing tests. Replace "NOT RUN" only for checks you actually ran.
Never write "passed" for a test you did not see pass.

If typecheck fails, fix the first error and rerun. Do not change a test to match broken code.
If a test expectation is wrong, say so in the log with the reason, then change it.

## 3. Failures on the baseline (CI on dev, run 47959952637)

Two failures were visible in the log tail:

1. `test/graph-replay.test.mjs:54`, "an earlier revision leaves out everything recorded after
   it": the actual value is `[]` and the expected value is `['message-1']`. The message is
   recorded at minute 6 and the cutoff is minute 5, so the code may be right and the test
   wrong. The owner must decide which side is wrong. Do not edit the test to pass without that
   decision.
2. `test/renderer-resources.test.mjs`, "Missing renderer resource route: /shared/continuous.js".
   `src/renderer/smart.ts` imports `../shared/continuous.js`, but the resource table in
   `src/main/index.ts` (around lines 66 to 96) has no entry for it. This is a real product gap.
   Add the entry in the style of the others, then rerun the test.

The plan says five tests fail on the baseline. Only these two are confirmed. The other three,
including the worktree-apply Git subprocess errors, are not in the visible tail. To read them,
open https://github.com/RyRyGuy2/Honeycomb/actions/runs/47959952637 while signed in, or have the
assistant read the logs with the GitHub checks tool (it returns only the tail).

## 4. Finish the plan, commit by commit

One commit per step. Keep commits small, follow the message style in `git log`, and update the
log table after each. Numbers are the plan's.

### Commit 02: reliable worktree apply (blocked until reproduced)

1. Get the full failing log (section 3).
2. Reproduce in a temporary repository: make a repo, commit, create a worktree, apply a reviewed
   change through the same path as `src/service/worktree.ts` near line 426 (`git send-pack`
   with `--receive-pack=git -c receive.denyCurrentBranch=updateInstead receive-pack` and
   `--force-with-lease`).
3. Decide whether the failure is a product defect (quoting, Git not found on PATH, hooks,
   inherited environment) or the environment. Fix only product defects.
4. Add a regression test in `test/worktree.test.mjs`.
5. Acceptance: reviewed contents and index preserved; binary and untracked files survive;
   stale-review protection still works; conflicting project edits are refused.

### Commit 05: persist routing policies safely (not started)

1. Find where Smart settings are saved: search for `parseSmartSettings` and the settings file
   in `src/main/index.ts`.
2. Add a new additive key for routing policies, schema version 1. `src/shared/routing-policy.ts`
   already parses it. Do not rename or remove existing Smart keys.
3. Before the first write, copy the existing settings file to a timestamped backup in the app
   data folder.
4. Revision guard: a save with an older revision is refused with a clear message.
5. Write to a temporary file and rename it over the original, so a failed write keeps the prior
   file.
6. Old files without the new key load unchanged. No migration enables automatic execution.
7. Tests: old file loads; a future schema is refused and preserved; a failed write keeps the old
   file.

### Commit 06: connect routes to quota pools (not started)

1. Use `resolveAccount` in `src/shared/quota-registry.ts` for each route's `poolId`. Do not
   invent a new pool scheme.
2. Use the existing usage ledger (`src/service/usage-ledger.ts`) and budgets
   (`src/service/usage-budgets.ts`). Do not add a second balance store.
3. Tests: two routes on one pool show one balance; independent pools stay independent; unknown
   usage stays unknown.

### Commit 08 finish: wire the failure decision (decision function exists, not called)

`src/shared/route-failures.ts` has `decideFailure`, and nothing calls it. The caller to change
is the retry loop in `src/service/smart-workflow.ts` (starts near line 351). It matches text with
`QUOTA_ERROR`, `RUNTIME_LIMIT_ERROR` and `MODEL_LIMIT_ERROR` (around lines 437 to 439). Replace
the text matching with `classifyFailure` from `src/shared/capacity-learning.ts`, then call
`decideFailure`. Keep current behavior when no routing policy is saved.

### Commit 09: durable handoff (not started)

New file `src/service/route-handoff.ts`. Required order: running, stopping (wait for confirmed
termination), checkpointing, selecting, starting, running. Persist the intended switch before
launch. Reuse the worktree lease in `src/service/worktree.ts`. A timeout waiting for termination
parks the job and never grants a second writer. An ambiguous launch becomes interrupted, not
replayed. Test each crash point with a fake clock and a fake provider, with no real sleeps.

### Commit 10: automatic worker rotation (not started)

In `smart-workflow.ts`, replace the quota replacement prompt with automatic continuation, only
when a saved policy and the job approval allow it. Keep manual replacement for legacy and
unsupported routes. Acceptance: fake exhaustion on route 1 continues the same worktree and
milestone, records both attempts, and parks once when the chain is empty.

### Commit 11: coordinator fallback (not started)

Use the coordinator chain. Coordinator replacement must never rerun completed workers or start a
second editor.

### Commit 12: saved workflows and continuous recovery (not started)

Files: `src/service/workflow-runner.ts`, `workflow-runs.ts`, `checkpoints.ts`;
`src/shared/checkpoints.ts`, `continuous.ts`. Retries stay within the logical step, and review
gates are kept.

### Commits 13 to 15: desktop UI (not started)

Files: `src/renderer/app.ts`, `smart.ts`, `styles.css`, `src/service/connector-setup.ts`. These
need the Electron app running and screenshots. Source alone is not enough to mark them done.

### Commits 16 to 18: MCP (needs a decision first)

Commit 17 adds a dependency: an MCP SDK. Approve one, pin it in `package.json` and
`package-lock.json`, and record the version. Then:

- Commit 16: `src/service/mcpbridge.ts`, one service owner, per-user local IPC, scoped project IDs,
  idempotent starts.
- Commit 17: `src/mcp/server.ts` over stdio. Protocol output on stdout only; diagnostics on
  stderr.
- Commit 18: `src/providers/mcp-worker.ts`, tested against fake servers.

### Commit 19: Codex and Claude setup (not started)

Do not use the removed `codex mcp-server` command. Before writing any snippet, check the
installed Codex App Server protocol and the installed Claude Code MCP flags. Record live smoke
results separately from fixture tests.

### Commit 20: Freebuff gate (not started)

Default outcome: manual handoff. Write `docs/freebuff-mcp-decision.md` recording the blockers:
no verified vendor authorization for a third-party bridge, the terms page not retrieved, and
worktree scoping and stop behavior not verified. Do not ship an unverified adapter. Keep any
flag off.

### Commit 21: ranked build and review template (not started)

Files: `src/service/workflows.ts`, `src/shared/workflows.ts`. Limits are in plan section 8. The
demonstration uses synthetic routes only. The template never applies a diff.

### Commit 22: crash and recovery tests (not started)

Plan section 9 lists the scenarios. Use fake providers and no real accounts.

### Commit 23: Windows packaging (not started)

Run `npm.cmd run pack:win`. Check that the stdio entry point starts from the packaged app path,
which may contain spaces.

### Commit 24: documentation (not started)

Update `README.md`, add `docs/mcp-setup.md`, keep `docs/freebuff-mcp-decision.md`, and finish
the progress log with commit hashes and exact check results.

## 5. Decisions only the owner can make

1. Which side of the graph-replay expectation (section 3) is wrong.
2. Approve the MCP SDK dependency and its version (Commit 17).
3. Freebuff: pursue an adapter at all, or keep manual handoff (the default).
4. The exact provider wording for credit exhaustion (section 6).
5. Whether a dynamic router may serve a granted fallback chain. Today it is excluded even when
   granted (`skipReason` in `src/service/route-selection.ts`).
6. Whether to run CI on this branch. `ci.yml` runs only on pushes to `dev` and on manual
   dispatch, so pushes to this branch do not run tests.
7. Which live accounts to smoke-test. Use minimal read-only requests. Never force real exhaustion.

## 6. Known gaps in the committed code

- `resolveRoute` and `decideFailure` are called from `src/service/smart-workflow.ts` through
  `src/service/smart-route-bridge.ts`. This happens only when a saved policy exists. Without a
  policy, the legacy ranking and the text matching stay unchanged.
- "Rate limit reached for your account credits" is classified as a throttle, not exhaustion.
  If a provider reports real credit exhaustion in that wording, the pool is not blocked for its
  sibling routes.
- A dynamic router is excluded under a granted fallback (decision 5).
- `src/service/smart-routing.ts` keeps the legacy sort for jobs with no saved policy. With a
  saved policy, the saved order decides and billing never reorders it.

## 7. Rules for whoever continues

- Do not merge, publish, or apply the final diff without the owner.
- Do not push unless asked.
- Never commit secrets, `.env` files, tokens or private transcripts.
- Do not reset user changes. Do not force-push.
- Commit messages: lowercase type prefix, like `feat:`, `fix:`, `test:`, `docs:`. No signatures
  and no tool attributions.
- Keep `docs/routing-mcp-progress.md` accurate. Record actual results only.

## 8. Rollback

Each commit is small. Revert in reverse order with `git revert`. This branch has not written a
settings file, since Commit 05 is not done, so there is no persisted state to undo.
