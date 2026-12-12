# Freemilk task: add another live provider to the usage tracker

Honeycomb's owner wants the Usage tracker to show current remaining usage and reset times from connected providers wherever reliable account data is available. Implement the **non-Antigravity half** of this work. Another developer is implementing Antigravity's `agy usage --json` integration concurrently; do not edit that integration or its tests, and coordinate any overlap in shared files.

## Objective

Investigate the installed and supported connectors other than Antigravity, prioritizing GitHub Copilot CLI, Claude Code, and Kiro CLI. Identify a documented, read-only, non-interactive usage or quota interface that can return an account's actual remaining allowance and/or reset. Implement live tracking for at least one provider if the interface and its response semantics can be verified. If several are safely verifiable, implement those too. Existing Codex and OpenCode Go readers already exist; do not duplicate them.

If a provider requires an interactive TUI, an undocumented/private endpoint, scraping credentials, a paid request, or guessed model/account mappings, leave it unavailable/manual and explain the limitation. Do not manufacture percentages, reset times, account identities, or claims that account access has been verified. Do not send model prompts merely to measure usage.

## Work independently

- Use your own branch or isolated checkout based on the latest `origin/dev`; preserve unrelated workspace changes. The Antigravity work may not yet be committed when you begin.
- Read `docs/usage-tracking.md`, `docs/usage-tracking-next-plan.md`, `src/service/connector-quota.ts`, `src/shared/quota-registry.ts`, and `test/connector-quota.test.mjs` first.
- Research current first-party documentation and inspect installed CLI help. Where an account is already signed in, obtain a minimal redacted real response only if it is read-only and available. Do not print or commit tokens, email addresses, raw account data, or prompts. If live access is unavailable, say so and use documented, representative fixtures without claiming a live check.
- Prefer a provider-specific module for parsing and reading. Make only the minimal integration change needed in shared quota routing/registry/UI files; Antigravity work is concurrently touching those files. Preserve the existing five-minute caching, refresh, stale and unavailable behavior, cancellation, environment handling, and CLI discovery conventions.
- Show remaining values, units, labels, reset time, checked time, and stale/unavailable state only when supported by evidence. Preserve distinct accounts, model groups and billing pools. If an exact model-to-pool mapping is unverified, show a group-level reading without using it to block or rank unrelated routes.
- Handle missing executables, unsupported CLI versions, signed-out accounts, timeouts, malformed/partial responses, and failed refreshes without interactive login prompts, sensitive output, or false zero/full balances. Never change connector permissions or sign-in state.
- Update the appropriate usage documentation with the provider, source, limits and verification status. Do not alter the Antigravity documentation or implementation.

## Validation and handoff

Add focused tests for supported and malformed responses, reset timestamps and units, model/pool scope, failure behavior and stale data; verify existing routing behavior remains safe. Run `npm run build` and the relevant quota/usage tests. Perform a live read only when the signed-in account and environment permit it, and report whether it worked. Explain exactly what was implemented, what remains unknown, the tests run, and any shared-file conflicts to resolve with the Antigravity change. Do not merge or push unless the owner separately asks you to.
