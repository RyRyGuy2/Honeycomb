# Usage tracker: implementation review and next-work plan

**Reviewed:** December 5, 2026, America/Los_Angeles.

**Implementation baseline:** `4a28fd6` on `origin/dev`, including the journal/learning implementation introduced in `8f99201`.

**Review branch:** `codex/usage-tracking-review`.

**Original design:** [Usage-limit tracking plan](usage-limit-tracking-plan.md).

**Scope:** Review the implemented tracker, repair verified defects, then prioritize the remaining work; this is not a claim that every provider now exposes a live percentage.

## Implementation review

### What the implementation delivers

The implementation adds an append-only JSONL journal, normalized numeric usage events, legacy-ledger migration, backups, JSON import/export, daily CSV summaries, manual readings, a provider reset registry, timezone-aware reset calculations, OpenCode daily selections, and a mean-capacity estimator. Codex and OpenCode Go retain their existing account readers. Most other connectors have a declared reset strategy and manual/unknown telemetry rather than a live account integration.

JSONL instead of SQLite is a documented implementation decision: a packaged Windows database driver has not been validated. Keeping it behind `createUsageStore` is reasonable for now, but memory use, indexing, durability, and backup verification need further work before calling this a long-term database solution.

| Original requirement | Actual state after this review |
| --- | --- |
| Show applicable reset windows for every connector | A registry covers all registered connector IDs and custom profiles; published calendar rules calculate dates, while account-specific anchors often remain unknown. |
| Track remaining percentage | Reported Codex/Go windows, manual readings, local budgets, and eligible learned OpenCode estimates are supported; unsupported percentages stay unknown. |
| Learn each model's capacity | OpenCode's proposed Zen daily pool has the initial estimator; general account/model identity and telemetry semantics are not verified across all backends. |
| One model per provider day | A daily selection is persisted; automatic routing respects it for models recognized as free, and explicit choices can create a mixed period. This is not a complete account-level enforcement mechanism. |
| Preserve usage after deleting chats | Numeric journal history and manual Freebuff handoff activity now drive the activity view; deletion does not replenish stored usage. |
| Keep everything over time | Journal evidence is retained, and JSON export is complete; CSV export now visits every bounded history page. Persisted estimator snapshots, detailed request accounting, and durable plan/rule versions are still incomplete. |
| Learn how much each model delivers | Basic token capacity exists; an efficiency helper exists, but a complete model-efficiency view and reliable percentage/cost attribution remain future work. |
| Explain uncertainty | Sample counts, range, lower bounds, exclusions, manual sources, and provisional schedules exist; baseline proof, external use, and account scope need stronger evidence. |

### Defects repaired in this review

1. **Activity disappeared with chat history.** The Usage page now reads paginated journal rollups rather than renderer-held runs. Rollups include runs with no usage report without inventing zero token consumption. Manual Freebuff attempts are also journaled, including restored handoffs, and no longer depend on the visible workflow list.
2. **The page refreshed the wrong view.** Run/workflow change handlers checked whether Settings was open; they now refresh while Usage is open. Superseded asynchronous history requests cannot replace a newer selection.
3. **CSV export silently stopped at 1,000 groups.** History now accepts bounded offsets, and both the activity view and CSV export read all required pages. Hourly buckets retain their timestamps; counts represent runs started, so a long run's token updates do not count as additional starts.
4. **Mixed models could still show independent remaining balances.** Live estimates now inspect all models in the shared period, including runs lacking telemetry, and suppress percentages when the period is mixed. Prior comparable samples remain visible.
5. **Old work changed learning generations on replay.** Replayed runs and their token events now retain their original generation after a plan/promotion change.
6. **Learning stopped after 800 calendar periods.** The sample builder now visits observed closed periods, so recent days still train after years of historical data or a long gap.
7. **Import validation accepted incomplete typed records.** Every record kind now validates its required fields, nested counters, percentages, optional values, and selection overrides before indexing. Invalid/null exports do not crash downstream projections. Existing record keys win during import, preventing an old export from rolling back current counters/status; revision-aware conflict resolution remains future work.
8. **Manual readings collided or leaked across backends.** Latest readings are keyed by pool, model, and label, and OpenCode readings keep their backend scope. A reset-only manual reading now appears in the schedule even without a percentage and becomes awaiting-confirmation after its timestamp.
9. **Global/other-window limits could train a daily allowance.** Global-capacity wording and authentication failures no longer train personal capacity. Explicit weekly/monthly/hourly exhaustion is distinguished from the learning window, and merely mentioning a daily limit no longer establishes exhaustion. Classification is still conservative text interpretation, not verified provider metadata.
10. **Failed disk writes looked successful to callers.** `flush()` and backup now reject after a failed journal write. A later append recovers by atomically saving the complete in-memory snapshot, including previously unsaved records. Import waits for persistence before reporting completion.
11. **Rolling recovery included invalid debits.** Future timestamps and zero/negative debit amounts no longer delay first-release or full-refill calculations.

Regression tests cover each of these behaviors. An unrelated connector-picker CSS edit made concurrently in the workspace is outside this review and is excluded from its commit.

### Verification and limits

Run TypeScript checking, build, the targeted usage/reset/routing tests, and the complete Node suite before pushing. The restricted sandbox initially caused four Git worktree apply tests to fail with remote-access errors; the worktree suite passed when rerun outside that sandbox, and the full suite is checked in the same environment. Final test totals are recorded below after the last run.

This review uses code inspection, deterministic fixtures, and integration tests. It does not authenticate every provider, independently measure real quotas, or certify every provider's CLI/status format. No packaged desktop visual pass or live quota-exhaustion experiment was performed. Scheduled provider rules remain the researched defaults from the original plan, not a fresh claim that all provider terms were reverified today.

## Next-work plan

### Priority 1: establish trustworthy account, pool, and baseline identity

**Problem:** `resolveAccount` mostly derives pools from connector/model strings. It cannot distinguish two signed-in accounts, every plan generation, or free versus paid Zen use. The collector's global creation marker alone cannot prove that a particular account started a period with a full allowance or had no use elsewhere.

**Work:**

- Introduce persistent opaque account/profile IDs, verified backend route, billing mode, plan/promotion version, and explicit shared-pool links. Keep model branding separate from the account identity.
- Require verified free-tier entitlement or a clearly provisional user selection before enrolling a model in Zen free learning. Paid Zen models and unrelated subscriptions must not silently enter the free pool.
- Record a baseline per account/pool/period, including its source and whether outside usage is included. A missing baseline must keep an exhausted day incomplete rather than eligible.
- Offer a clear setup action to choose the daily learning model and record overrides. Show the pool being pinned and why; a paid model choice is not automatically evidence about the free pool.
- Do not infer that Hermes uses Nous from a model-name prefix alone; consume a verified backend/profile binding. Likewise, model routes through different clients must share balances only with confirmed account evidence.

**Acceptance:** Switching accounts cannot combine capacities; paid Zen activity cannot lower a free balance; a new or partially observed pool cannot produce an apparently complete training sample; confirmed shared clients count one pool once. Add fixtures for each case before enabling broader learning.

### Priority 2: normalize request usage and reconcile account readings

**Problem:** The collector assumes cumulative per-run counters, but provider streams can contain per-request deltas, final totals, cache subsets, or session-lifetime counters. A displayed run can contain many requests. Reported observations are saved, but full consumption-cutoff reconciliation is not implemented.

**Work:**

- Give each adapter an explicit counter contract: delta, per-request total, per-run cumulative, or session cumulative with an offset. Store actual request IDs, sequence/revision, counter resets, model/effort, and timestamp confidence.
- Keep input, output, cache read/write, and reported reasoning usage separate with tested overlap rules. Never count cache subsets twice or treat a single run as one model request.
- Mark final-only runs spanning a reset as uncertain allocations. Preserve their total while excluding unsupported precise period splits from learning.
- Anchor shared pools to fresh account readings with a provider usage cutoff. Subtract only local usage known to occur after that cutoff; display pending/uncertain overlap separately.
- Attribute unreconciled external consumption to the pool, not a guessed model. Classify explicit pre-inference quota rejections separately from failures that may already have consumed tokens.
- Replace text-only exhaustion decisions with provider error codes/window IDs where available; retain unknown for ambiguous errors.

**Acceptance:** Replayed requests, counter restarts, resumed sessions, retries, multiple agents, delayed reports, and external usage preserve exactly-once totals. A reported 40% balance is not debited again for usage it already includes. True request-rate limits cannot become learned token limits.

### Priority 3: make account reset settings actually drive each window

**Problem:** Registry schedules often list several possible plan windows without knowing which plan applies. Manual readings now preserve explicit timestamps, but they do not establish a reusable account rule/anchor or prove that a reset occurred. Helper functions for a combined headline and recovery time are not yet a complete UI flow.

**Work:**

- Add account window configuration for the actual plan: calendar/IANA timezone, first-use session, fixed anchor, rolling lookback, billing cycle, or one-time grant. Do not show a paid-only window as active for a verified free plan.
- Bind observations and manual anchors to specific windows and retain rule versions. Keep percentages, reset timestamps, and freshness independent.
- Show all applicable windows, the tightest known percentage, an incomplete flag for unknown windows, and the latest known recovery among blocking windows. Distinguish first rolling release from full refill.
- Show local time and UTC in the main reset description, not only a tooltip. Preserve awaiting-confirmation after predicted recovery; observe the next supported balance refresh or user-requested success without generating wasteful probes.
- Track provider-granted/purchased resets, promotions, renewals, expiry, refunds, and manual corrections as distinct adjustments. Do not mix included credits with purchased overage.

**Acceptance:** A manual weekly reset survives restart and affects its intended account window; a five-hour refill does not clear an exhausted weekly pool; unknown anchors stay unknown; changing display timezone does not move account anchors.

### Priority 4: strengthen storage recovery and large-history performance

**Problem:** JSONL retains useful evidence, but current projections rebuild in memory, backup verification counts lines rather than comparing a complete logical snapshot, and startup/read failures need clearer recovery behavior. Import conservatively keeps existing keys because records lack a full revision/conflict policy.

**Work:**

- Serialize backup creation with journal writes and verify parsed record identities, values, schema version, and checksums before rotation. Keep quarantine files and last known good backups separate from ordinary retention.
- Make startup failures visible and prevent replacing an unreadable journal with a partial workspace reconstruction. Add fault-injection cases for truncation, failed rename, partial append, read denial, interrupted import, and unavailable disk space.
- Add record revisions and an explicit import conflict report; older snapshots must not overwrite newer ones, while genuinely newer updates should be importable without duplicate consumption.
- Benchmark 100K and 1M numeric events, multi-year gaps, many models, and multi-page history. Add stable snapshot/cursor queries and incremental projections so history refreshes do not repeatedly scan everything.
- Validate the SQLite option in a packaged Windows build before choosing it. If JSONL stays, document the memory/performance limit and an indexed storage migration path. Keep export and history deletion semantics unchanged.
- Surface storage health in the tracker so successful model execution cannot hide a failure to persist its usage.

**Acceptance:** A backup restores to the same logical usage totals and selections; corruption never replenishes an allowance; interrupted imports report the actual durable state; large-history paging has no omissions/duplicates; removing chats/connectors preserves usage history.

### Priority 5: finish model insights, generations, and warnings

**Work:**

- Persist estimator snapshots and the exact eligible sample IDs, rule version, counter semantics, confidence inputs, and exclusion reasons used at prediction time. Recomputing a current estimate is not a replacement for historical predictions.
- Wire confirmed plan/promotion changes and evidence-backed drift into generation changes; the drift helper alone does not trigger this lifecycle.
- Show tokens, actual requests, completed tasks, credits/cost, and coverage per model and period. Only show tokens/tasks per 1% when aligned isolated account readings support that attribution. Throughput is not a quality score.
- Add history filters, custom date ranges, coverage indicators, and a limit/recovery timeline. Preserve lower-bound days without averaging them as total capacity.
- Wire the existing 20%/10%/0% threshold helper into one deduplicated notification lifecycle per account/window. Persist threshold state across restarts. Estimates remain advisory and must not silently block execution or enable paid overage.

**Acceptance:** Users can open any saved prediction and see its inputs; external or mixed-model periods cannot create a confident per-model percentage; warnings do not repeat after restart or conflict with the reported-quota warning loop.

### Provider rollout order

| Stage | Providers | Required evidence before claiming live support |
| --- | --- | --- |
| A | Codex and OpenCode Go | Real, redacted account-response fixtures; exact scope, freshness, and usage cutoffs; five-hour/weekly/monthly recovery tests. |
| B | OpenCode free / Zen | Confirmed free model routing, daily pool scope and reset evidence, complete normal-work periods, and verified limit classification. Keep midnight UTC provisional until confirmed. |
| C | Claude, Antigravity, GitHub Copilot, Kiro, CodeBuddy, Vibe, Omi | Supported CLI/account status formats and actual plan anchors; preserve manual/unknown states when a stable reader is unavailable. |
| D | Kilo, Cline, Darce, Cursor/Grok Build, Devin, Alysis, Clixad | Actual unit and shared-pool scope, plan-specific windows, promotion changes, and hourly/rolling semantics where applicable. |
| E | Freecode, Freebuff, Hermes, Nous, Microsoft Copilot Windows/Web, custom profiles | Confirmed handoff/session billing or backend/account binding; no invented token counters or automatic quota assumptions. |
| Setup only | Huawei CodeArts | A runnable integration and account entitlement must exist before tracking can be advertised. |

Prioritize identity and counter semantics before adding new percentage bars. A published schedule can ship independently, clearly labelled, even when an exact balance cannot yet be obtained.

### Suggested delivery batches

1. **Account-aware learning:** Priority 1 plus free/paid Zen enrollment and baseline regressions.
2. **Correct usage accounting:** Priority 2 with request-level replay and reconciliation fixtures.
3. **Account reset editor:** Priority 3 with multi-window UI and timezone checks.
4. **Recovery and scale:** Priority 4 with packaged Windows storage verification.
5. **Insights and provider expansion:** Priority 5 and the rollout stages, retaining honest unknown/manual states throughout.

Each batch should include focused tests, TypeScript/build checks, a full regression run for shared persistence/routing changes, and a packaged desktop smoke check where user-visible behavior changes. Avoid one large release that enables every unverified provider reader simultaneously.

## Final validation record

- `npm run typecheck`: passed.
- `npm run build`: passed.
- Complete Node suite on Windows: **276 passed, 0 failed, 0 skipped**, run with `node --test --test-reporter=tap` after rebuilding.
- Worktree suite outside the restricted sandbox: passed; the four failures from the initial restricted run were not reproduced there.
- `git diff --check`: passed.
- New regression coverage includes malformed imports, stale-import rollback, mixed-model live estimates, generation replay, manual backend scope and reset-only timestamps, competing quota windows, multi-year learning, paginated/hourly history, Freebuff handoffs, failed-write recovery, and invalid rolling debits.
- The complete suite required an unrestricted execution context for the existing local Git worktree apply tests. This is an environment qualification, not a claim that the restricted run passed.
- Live provider account verification and packaged desktop visual testing remain outstanding as described above.
