# Implementation notes

Decisions taken while implementing `docs/usage-tracking.md` that the plan left open, and what is still unverified.

## Best-direction calls

1. **Storage is append-only JSON Lines, not SQLite.** The plan asked for a versioned SQLite database
   *after* confirming a packaged Windows driver. No `better-sqlite3` (or equivalent) is a dependency, and
   Electron 45 ships its own Node, so a native module would need `@electron/rebuild` in the release workflow —
   an unverified risk on `windows-latest`. The store sits behind `createUsageStore`'s interface (append, index,
   backup, export, import, flush), so swapping in SQLite later touches one file.
2. **Learning is scoped to pools the registry marks `dailyLearning`, currently OpenCode Zen free only.** Other
   unpublished allowances stay unknown/manual rather than accumulating samples that cannot be validated.
3. **Only a confirmed personal quota exhaustion trains capacity.** HTTP 429, overload, timeouts, cancellation and
   exhausted shorter windows are classified separately. Only a *literally matched* quota phrase is `quota_exhausted`,
   which is a deliberate bias towards under-learning: a missed exhaustion just adds no sample.
4. **Advisory vs blocking.** Learned estimates and manual readings are marked `advisory` and are skipped by
   `remainingPercent`/`quotaWarning`, so they never block or rank routing. Provider-reported windows and the
   existing local budgets keep their current behaviour (estimated budgets still block, as today).
5. **Provider-confirmed OpenCode exhaustion still blocks.** The existing `observed:<model>` window is kept and
   deliberately *not* marked advisory.
6. **`nextResetAt` on rolling rules is left unset**, with `nextReleaseAt` (first debit released) and
   `fullRefillAt` (all released) set instead, so "the earliest reset" cannot be confused with "fully usable again".
7. **Daily model pinning only restricts free models.** If the pinned model and the candidate both come from Kilo's
   verified-free set, the other free model is filtered out; paid Zen models are not affected and can still be an
   override.
8. **No new dependencies, no build changes.** TypeScript only, plus `Intl` for timezone arithmetic.

## What is verified, and how

`npm run typecheck` and `npm test` cannot run on this device. CI (`.github/workflows/ci.yml`, windows-latest)
runs typecheck and the full suite on every push to `dev`. The new logic is covered by
`test/reset-rules.test.mjs` and `test/usage-learning.test.mjs`:

- every reset date in section 3.1 of the plan, daylight-saving day lengths (23h and 25h), leap-day and short-month
  billing renewals, Monday boundaries across a year end, and an unchanged UTC anchor when the display timezone
  changes;
- rolling release versus full refill, session windows that start only on a request, and an unknown anchor staying
  unknown;
- the illustrative learning example (1.8M/2.1M/2.0M -> 69% remaining), provisional versus estimated, the 14-sample
  and 60-day windows, lower-bound handling, and exclusion reasons;
- cumulative stream deltas, replay idempotency, corrupt-line quarantine, export/import round-trip, legacy migration
  and factory-reset coverage of `usage-journal.jsonl` and `usage-backups/`.

## Follow-ups worth doing next

- A threshold notification for learned estimates (20%/10%/0%). The pure helper `crossedThreshold` exists and is
  tested; only the desktop notification wiring is missing, deliberately, to avoid duplicate notices with the
  existing `checkQuotaWarnings` loop.
- The usage page still groups activity by the runs the renderer holds. Moving it onto `usage-history` (already
  exposed over IPC) would make totals survive chat deletion in the UI as they already do in storage.
- Replace the JSONL store with SQLite once a packaged Windows driver is verified in `release.yml`.
- Real account fixtures for Codex/Go anchors, OpenCode free scope, Kilo hour semantics, Omi output and Freebuff
  billed sessions, then flip the registry confidence labels.
