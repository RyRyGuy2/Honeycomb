# Continuous workflows progress

Baseline: dev at b15a642. This ledger records what is implemented in the continuous Smart job slice and the checks actually run. Older transcripts and documents are not evidence of fresh results.

## Shipped

1. **Versioned job record.** `src/shared/continuous.ts` defines the validation, seeding, budget accounting, handoff packet and milestone completion helpers. `ContinuousJob` (version 1) is persisted inside `WorkflowRun.smart.continuous` by the existing Smart run store, so no new store was added. A job is created only when the owner sends `SmartRunRequest.continuous`; ordinary Smart keeps its five-attempt default.
2. **Milestone advancement.** The coordinator receives the goal, acceptance criteria, milestone states, evidence, attempts, budget and handoff packet. Delegate actions carry an optional `milestone` id. Code enforces the loop:
   - a project milestone becomes `implemented` only after an editing worker completes;
   - it becomes `completed` only after a separate non-editing Code worker whose inputs include the implementation step completes;
   - `finish` is rejected while any milestone is open (repair prompt), and after two premature attempts the job parks as blocked;
   - an identical task signature (milestone, edit, mode, inputs, title, prompt) repeated without progress parks the job;
   - transitions are saved before a provider run starts.
3. **Worktree and context.** The job reuses Honeycomb's single active run and single saved worktree, so there is still exactly one writer. The bounded handoff records the goal, remaining milestones, decisions/evidence, changed files, worktree base commit, run revision and last test evidence. No parallel writers are enabled; concurrency settings were not widened.
4. **Recovery.**
   - Restore normalizes saved jobs, marks unfinished continuous work `interrupted`, preserves completed milestones and the worktree, and clears session-only no-progress state.
   - `resume` deliberately continues an interrupted continuous job without replaying completed steps, provider starts, commits or applies.
   - Quota/timeout handoffs pause the job at a safe boundary and keep the partial worktree; choosing a route continues the same milestone.
   - A deliberate reply to a budget pause extends the bounded budget (attempts, time, tokens, cost) without resetting progress. Unknown cost/token reports park the job rather than counting as zero; the owner can accept a best-effort guard by replying.
5. **Controls.** The Smart composer has an explicit "Continue across milestones" opt-in with acceptance criteria, optional ordered milestones and a worker attempt budget. The run outline and waiting panel show goal, acceptance, milestone states and attempts, evidence, current step, budget remaining, waiting reason and stop reason. Stop parks the job with a reason; provider selection and safe retry use the existing picker/resume paths.
6. **Tests.** `test/continuous-workflow.test.mjs` uses a fake provider to cover milestone review, premature finish, provider-limit rotation, restart recovery without replay, attempt budget exhaustion plus deliberate continuation, unknown cost, failed review then revision, repeated-task detection and stop isolation.

## Checks run

- `npm run build` (tsc + renderer asset copy): passed.
- `npx tsc --noEmit`: passed.
- `node --test` (full suite): 279 tests passed (includes the 10 continuous scenarios).
- Desktop UI and a live provider smoke test were **not** run in this environment.

## Known limitations / next tasks

- Checkpoint export/resume is still wired only for standalone runs. Continuous jobs recover from the versioned Smart run store; they do not create or resume `Checkpoint` records.
- Saved (non-Smart) workflows still fail at a step on quota exhaustion; the continuous quota handoff exists only in the Smart path. Wiring the same safe parking and approved-replacement flow into `workflow-runner.ts` remains.
- The continuous UI was typechecked and served through the renderer resource test, but was not inspected visually in Electron.
- `docs/bootstrap-progress.md` and older honeycomb branches predate this slice; porting any of their edits still requires a fresh diff against current dev.
