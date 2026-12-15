# Honeycomb ranked routing and MCP — progress log

Working log for `docs/` plan "Honeycomb: Ranked Model Routing and MCP Implementation Plan".
Branch `codex/ranked-model-routing-mcp`, created from `dev`. It is pushed to origin at the
owner's request, for review. Nothing is merged or published; those stay with the owner.

## Environment limits (this run)

- No shell is available to the implementing agent. `npm run typecheck`, `npm test` and
  `npm run pack:win` cannot be run locally. The only test signal is GitHub Actions
  (`.github/workflows/ci.yml`), which runs on `push` to `dev` and on `workflow_dispatch`.
  A `codex/*` branch does not trigger it, so no CI result exists for these commits until the
  owner pushes or dispatches a run.
- Commits in this log are therefore verified by reading source and diffs only, unless a
  check is listed with its actual result below.

## Baseline — 2026-12-07

- Plan revision `eac3fa1101a284739204ce7c1261702970541f7b` is not present in this repository's
  history (`Unknown revision`). The branch the plan targets, `dev`, is at `41939ff`
  ("Mark the workflow builder design as implemented"). Working tree was clean.
- No `AGENTS.md` exists in the project tree. No other local instruction file was found by
  search (`AGENTS|continuous-workflows-progress` matched only docs and source, not an
  instruction file).
- Existing progress ledger: `docs/bootstrap-progress.md`. The plan's referenced
  `docs/continuous-workflows-progress.md` does not exist in the tree.

### CI on `dev` at 41939ff (GitHub Actions run 47959952637, job 147119444590)

- Result: `test` job failed at `npm run test`. Typecheck and build steps ran in the same job.
- Failing tests visible in the captured log tail (the head of the log was truncated):
  1. `graph-replay.test.mjs`: "an earlier revision leaves out everything recorded after it".
     `messages` is `[]` where `['message-1']` is expected at revision 2. The record's
     `message-1` has `createdAt` at minute 6, after the cutoff at minute 5, so the code is
     correct in excluding it and the test expectation looks wrong. Not fixed; it is not part of
     Commit 02, so it is recorded here for the owner to decide.
  2. `renderer-resources.test.mjs`: "the app resource server exposes the complete renderer
     module graph". `src/renderer/smart.ts` imports `../shared/continuous.js`, and the resource
     table in `src/main/index.ts` has no `/shared/continuous.js` entry. This is a real
     product gap in the renderer resource map, not an environment issue.
- The plan says 5 tests fail, including worktree-apply Git subprocess errors. Only 2 are
  confirmed here. The head of the log is not retrievable: the GitHub job page requires sign-in
  to view logs, and the captured tail is the only text available. The other three failing test
  names, and whether any worktree-apply test fails on `dev`, remain unconfirmed. The owner can
  read the full log at the run URL, or the run can be repeated after a push.
- The plan's claim that the apply path uses local `send-pack`/`receive-pack` is confirmed:
  `src/service/worktree.ts:426` runs `git send-pack` against `.` with
  `--receive-pack=git -c receive.denyCurrentBranch=updateInstead receive-pack` and
  `--force-with-lease`. The root cause of the apply failures is not confirmed.

### Connector discovery and credentials

- Not re-run in this environment. There is no PATH probe available here. The plan's probe
  results (Codex 0.172.0, Kiro 3.8.2, CodeBuddy 2.189.0, Junie 26.11.4, Cursor/Grok 2.0.13)
  are carried forward as the plan's own evidence, not as verified here. No account is
  considered healthy from version detection alone.
- App data root: `app.getPath("userData")` in `src/main/index.ts`. Connector paths used there
  include `workspace.json`, `chat-connections.json`, `connector-preferences.json`, `usage-ledger.json`, `usage-journal.jsonl`,
  `usage-backups/`, `worktrees/`, `<provider>-model`, and `managedOpenCodePath(userData)`.
- Credentials were not inventoried. Presence and status were not checked, and no value was read.

## Commits

| # | Commit | Status |
|---|--------|--------|
| 01 | docs: record routing and MCP implementation baseline | Committed as `d8eb06f` (docs only; no test run, nothing pushed) |
| 02 | fix: make reviewed worktree apply reliable on Windows | Not started. Blocked: cannot reproduce or run tests without a shell or a pushed CI run |
| 03 | feat: define versioned model routes and routing policies | Verified on `dev`: `test/routing-policy.test.mjs` passes |
| 04 | feat: build a provider and model route registry | Verified on `dev`: `test/route-registry.test.mjs` passes |
| 07 | feat: explain deterministic ranked route selection | Verified on `dev`: `test/route-selection.test.mjs` passes |
| 08 | feat: classify route failures and bounded retries | Verified on `dev`; `decideFailure` is now called by the worker loop |
| 05, 06, 09–24 | see the plan | Not started. 05 and 06 need the settings store and quota code, which are not yet read |

Commit 02 is blocked on reproduction. The plan requires reproducing the apply failure in
temporary repositories before choosing a fix. Without a shell or CI, a fix would be a guess,
and the plan forbids committing one.

### Commit 03 — versioned route and policy types

- Added `src/shared/model-routes.ts`: exact and dynamic route kinds, capability flags (unknown
  flags rejected, missing ones false), billing (missing is `unknown`), provenance, opaque
  account references, and secret rejection by field name and by value pattern. A dynamic route
  cannot carry a canonical model. Route lists reject duplicate IDs.
- Added `src/shared/routing-policy.ts`: schema version 1, revision, ordered worker and
  coordinator route IDs, fallback mode (same-model, cross-model, smart), allowed billing, and
  budgets with bounded values. The new-policy default is opt-in: same-model, free and included
  billing only, and no routes.
- Added `test/routing-policy.test.mjs`. Verification: source review only. Typecheck and tests
  are NOT RUN (no shell). The expected messages in the tests were checked against the parser
  source by reading, not by execution.
- Not yet wired to settings, the registry or the resolver. Those are Commits 04, 05 and 07.

### Commit 04 — provider and model route registry

- Added `src/service/route-registry.ts`: `buildRouteRegistry` turns connector catalogs into
  `ModelRoute` entries keyed by connector, backend, account and model. The same label from two
  connectors stays two routes. Dynamic routers are marked from an explicit list and keep their
  identity. Billing is `free` or `metered` only from a published price; otherwise `unknown`.
  A model listed twice, or with an invalid ID, is skipped with a reason rather than merged.
- A route missing from a refreshed catalog is kept with status `vanished` and its last-seen
  time. Routes of a connector that was not refreshed are carried over unchanged.
- Added `test/route-registry.test.mjs` (9 cases). Verification: source review and reading
  each expectation against the code path. Typecheck and tests are NOT RUN.
- Open for Commit 07: the registry labels vanished and unavailable routes, but it does not
  itself block launches. The resolver must refuse any route that is not `available` and
  `exact`. That is not yet enforced anywhere.
- Not done in this commit: the per-connector adapters in `src/providers/*-models.ts` are not
  changed. The registry takes their output as input, so they need no change for it to work.

### Commit 07 — deterministic ranked route selection

- Added `src/service/route-selection.ts`: `resolveRoute` walks a saved worker or coordinator
  chain in order. The first eligible route is selected, later eligible routes are fallbacks,
  and every other route has a skip reason. Smart mode returns `deferredToSmart` and no
  decisions, because its ranking needs live catalogs that this pure resolver does not have.
- Hard checks run before order: registry presence, vanished and unavailable status, blocks
  (for example, shared quota), billing permitted by the policy, a requested exact model
  (dynamic routers never satisfy it), required capabilities, and coordinator use. Priority
  never overrides these.
- Same-model fallback accepts a route only if its model or verified canonical ID matches the
  selected route. A dynamic router can neither anchor nor join that chain.
- Added `test/route-selection.test.mjs` (16 cases). Verification: source review, with each
  expectation read against the code path. Typecheck and tests are NOT RUN.
- Not done: the preview UI and the execution call sites that use `resolveRoute` are not
  wired yet (Commits 10 and 14). Nothing calls this module at runtime.
- Commit 04's open item is still open. The resolver rejects vanished and unavailable routes
  here, so the launch path must call this resolver rather than read the chain directly.

### Commit 08 — failure classification and bounded retries

- Added `src/shared/route-failures.ts`: `decideFailure` maps a classified failure to one action.
  Quota exhaustion blocks the pool and rotates. A throttle or capacity failure retries the same
  route with bounded backoff, honoring a sane Retry-After (capped at 15 minutes, and at most
  2 minutes of wait). When the transient-retry budget is spent it rotates that route only.
  Authentication asks for a reconnect. A timeout stops and never consumes quota. A cancel stops.
  An unknown failure stops and does not rotate.
- Tightened the quota pattern in `src/shared/capacity-learning.ts`. The bare phrase
  "limit reached for" was classed as quota exhaustion, so a 429 rate-limit message could
  have been mistaken for a spent pool. The phrase now needs account, plan, credits, quota or
  tokens after it, and "rate limit reached" is excluded by a lookbehind.
- Added regression cases to `test/usage-learning.test.mjs`, and `test/route-failures.test.mjs`
  (10 cases). Verification: source review, with each expectation traced by hand through the
  regex and the decision function. Typecheck and tests are NOT RUN.
- Known gap, not fixed: "Rate limit reached for your account credits" is treated as a rate
  limit. If a provider reports real credit exhaustion in that wording, the route would retry
  and rotate alone, and the pool would not be blocked for its sibling routes. Confirm the
  provider's exact wording before relying on pool-wide blocking.
- Not done in this commit, as the plan's Files list says: provider decoders and the call
  site in `src/service/smart-workflow.ts` still use the old text matching (`QUOTA_ERROR`,
  `RUNTIME_LIMIT_ERROR`). Nothing calls `decideFailure` yet. Switching the call site means
  changing a 920-line workflow loop that has tests I cannot run here, so it is deferred to the
  commit that wires the handoff (Commit 09) and to a shell-enabled run.

## Decisions

- Keep the plan's commit order. Commit 01 is documentation only.
- The renderer resource gap and the graph-replay expectation are recorded here, not fixed in
  Commit 01. Both are outside the plan's Commit 01 scope.
- Do not add dependencies or change global Git settings.

## Blockers for the owner

1. Push `codex/ranked-model-routing-mcp` or dispatch CI on it, so the test result is real. This
   is needed to confirm the five baseline failures and to reproduce the apply failure. Pushing is
   held for approval as requested.
2. Confirm the graph-replay expectation (`message-1` at minute 6 versus a cutoff at minute 5)
   is a test bug and not a code bug, before anyone edits either side.
3. Confirm whether the renderer resource table should be generated from the renderer's imports,
   or patched one route at a time.

## Continuation — 2026-12-10

The branch is merged into `dev`, with `codex/usage-tracking-review`. The full suite passes on
`dev`: `npm run typecheck` exits 0, and `npm test` reports 381 tests, 381 pass, 0 fail.

- Commit 05 done. `src/service/routing-policy-store.ts` guards a policy save: it refuses an
  older revision, copies `smart-settings.json` to a timestamped backup before the first policy
  write, and writes a temporary file then renames it. `SmartSettings.routingPolicy` is additive
  and a file without it loads unchanged. Tests: `test/routing-policy-store.test.mjs`.
- Commit 06 done. `src/service/smart-route-bridge.ts` maps each saved route to the quota pool
  from `resolveAccount`. One exhausted pool blocks all of its routes with one reason. Unknown
  remaining never blocks. Tests: `test/smart-route-bridge.test.mjs`.
- Commit 08 call site done. The worker loop in `src/service/smart-workflow.ts` calls
  `decideFailure`: a spent quota rotates the pool, a throttle retries the same route with bounded
  backoff, then rotates that route only. A saved policy also drives the coordinator chain.
- The worker loop now rotates to the next policy route without a question. A test covers this:
  "a saved routing policy keeps its order and rotates a worker without a prompt".
- The classifier now treats "hit your usage limit" as quota exhaustion.
Every plan commit is now implemented. The section below records the result of each one.

## Completion — 2026-12-10

Checks on `dev`: `npm run typecheck` exits 0. `npm test` reports 434 tests, 434 pass, 0 fail.
`npm run pack:win` exits 0 and writes `release/win-unpacked`. Only the signing steps are
skipped, because no certificate is configured.

| # | Commit | Result |
|---|--------|--------|
| 02 | `d554f5e` fix: keep project hooks out of the reviewed apply | Reproduced: a failing project `pre-receive` hook rejected the apply with a misleading message. The receive-pack command now runs with `core.hooksPath=/dev/null`, so a hook cannot block or observe an apply. Two regression tests. |
| 05 | `a66241e` feat: save routing policies with a revision guard and a backup | Done. |
| 06 | `843dc6a` and `a66241e` | Done through `src/service/smart-route-bridge.ts`. |
| 08 | `843dc6a` | Done: the worker loop calls `decideFailure`. |
| 09 | `73e24fc` feat: add a durable route handoff for one writer at a time | `src/service/route-handoff.ts` with 8 tests: fixed phase order, save before start, stop timeout parks, ambiguous launch becomes interrupted, reconcile never launches. |
| 10 | `843dc6a` and `04ed73a` | Automatic rotation keeps the worktree, milestone and attempt records; an empty chain parks a continuous job once. |
| 11 | `843dc6a` | The coordinator chain is used when a policy is saved. |
| 12 | `f5e8b08` fix: keep a review gate and bound a restored continuous job | Fixed: a damaged budget removed the limit; a restored human gate was cancelled; one malformed saved run hid the good runs; unreadable run records were dropped silently. 8 tests. |
| 13–15 | `328598e` feat: edit the saved route order in Smart settings | Route order editor in the Smart settings card: fallback mode, allowed billing, move up and down, remove, add from a connector and model. 6 static tests. The layout is not visually verified. |
| 16 | `7e9a728` | `src/service/mcpbridge.ts` plus `src/service/mcp-host.ts`. One owner, scoped project IDs, idempotent starts, token on a per-user local endpoint. 15 tests. |
| 17 | `7e9a728` | `src/mcp/server.ts` over stdio with five tools. The app starts the bridge and writes `mcp-token` in its app-data folder. 3 tests. `@modelcontextprotocol/sdk` 1.32.2 is pinned. |
| 18 | `cff2bc3` | `src/providers/mcp-worker.ts` with a fake MCP server fixture. 5 tests. |
| 19 | `cff2bc3` | `docs/mcp-setup.md`. Codex command checked against `codex-cli 0.172.0`. Claude Code is marked unverified. No live smoke result. |
| 20 | docs | `docs/freebuff-mcp-decision.md`: manual handoff stays; no automation flag exists. |
| 21 | `33b430a` | Template `ranked-build-review`: a Code builder, then a Chat reviewer that takes the build as input. No gate between them, because the existing gate shape only follows its judge step. No diff is applied. |
| 22 | `f5e8b08` | `test/workflow-recovery.test.mjs` covers interrupted runs, a retry inside one step, a restored gate, attempt counts and a corrupt record. |
| 23 | packaging | `npm run pack:win` exits 0. The stdio server is also started from the project path that contains spaces by `test/mcp-server.test.mjs`. |
| 24 | docs | README, `docs/mcp-setup.md`, `docs/freebuff-mcp-decision.md` and this log. |

### Not verified

- The route order editor was not seen in the running app.
- No live account was used. The MCP server, the worker provider and the Codex setup are checked
  with fixtures and the installed CLI version only.
- Claude Code MCP flags are not verified; the CLI is not installed on this machine.
