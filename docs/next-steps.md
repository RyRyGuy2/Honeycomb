# Next steps after the connector routing fixes

Date: 2026-12-11

The runtime now reports route availability from discovery and adapter capability, keeps an explicit
route through planning and retries, accepts overlapping runs as `queued`, and records which route
each attempt used. The route fixes are on `dev`; no push was made.

This page lists what still needs a person, what to verify next, and the engineering work that is
worth doing after that.

## 1. Do these first

| Action | Why | How |
| --- | --- | --- |
| Restart the desktop and the MCP client | The desktop and the MCP adapter must load the new runtime build and the new connector configuration. | Close both, then start Honeycomb again and open a new MCP session. |
| Sign in to Kiro | The live check recorded `Kiro is not signed in.` Routes stay `auth-required` until a sign-in succeeds. | In a terminal: `kiro-cli login`. Then choose **Refresh** in **Connectors**. |
| Re-read the route list | Confirm the new build reports the same state that this machine saw in the isolated smoke test. | Ask the MCP client for `list_routes`, or open **Settings → MCP server**. |
| Choose the coordinator and worker routes | The old `config.json` lists editing-only connectors as coordinators. The runtime filters them, but the saved order still needs a clean choice. | In **Settings → Smart routing**, remove editing-only connectors from the coordinator order. Keep them in the worker order for edit work. |

Expected result: eight editing-only connectors show `supportedRoles: ["worker"]` and
`canCoordinate: false`. `clixad` shows `canEdit: false`. Kiro shows `auth-required` with the
`kiro-cli login` action until sign-in. All other saved routes show `ready` or a clear
`missing-executable` action.

## 2. Verify live behavior

Do these one at a time and keep the run IDs.

1. **Hosted model matrix.** Run one hosted model per connector and skip local Ollama routes. Use a
   short read-only prompt that asks for the exact reply `HONEYCOMB_SMOKE_OK`. Record the requested
   route, the actual attempt route, the outcome and the run ID.
2. **Edit-only connectors.** Pick one connector, for example Cline, and use **Code → Edit in
   worktree** in the desktop with a harmless change such as a comment in a temporary file. Confirm
   the worktree is created, the change stays isolated, and the run reports the attempt route. This
   is the largest unverified area: a read-only run correctly refuses these connectors, but their
   edit execution was not tested.
3. **Cancellation.** Start a long read-only run and call `cancel_run` while it is planning or
   running. Confirm the run ends as `cancelled`, the open attempt is not left `leased`, and a new
   run still starts.
4. **Restart recovery.** Start a run, stop the runtime, and start it again. Confirm the run is
   `interrupted`, the open attempt is `expired`, no provider launch is replayed, and `get_run`
   shows the recovery action.
5. **Overlap.** Start two read-only runs without waiting for the first. Confirm the second is
   `queued`, then completes when a slot frees; neither run fails with an active-run error.

## 3. Engineering follow-ups

In rough priority order:

| Item | Reason | Starting point |
| --- | --- | --- |
| Add a live edit smoke test for one editing-only connector | The read-only refusal is verified, but edit execution is not. This is the largest remaining correctness gap. | `test/` and the worktree path in `src/runtime/service.ts`. |
| ~~Make route health expire and clean up~~ (done 15 Dec 2026, `test/route-health.test.mjs`) | `route_health` rows were ignored after 15 minutes but stayed in the database. Expired rows are now deleted when health is read or recorded. | `RuntimeStore.routeProblems` and `recordRouteProblem` in `src/runtime/store.ts`. |
| ~~Add `checkedAt` and probe detail to `list_routes`~~ (done 15 Dec 2026, `test/route-health.test.mjs`) | Users could not see when discovery last ran. `checkedAt` now persists across restarts and appears in each route view and `list_routes`. | `SavedRouteView` and `routeList` in `src/runtime/service.ts`. |
| Cover auth warning and clear paths in the protocol tests | The runtime tests cover the service, but the MCP response shape for `warning` is only checked by hand. | `test/runtime-routing.test.mjs`, `src/mcp/server.ts`. |
| Document and test Claude Code setup | Claude Code was not installed on this machine, so its MCP command is not verified. | `docs/mcp-setup.md`, then a live check on a machine with the CLI. |
| Consider a per-model route status | Sign-in evidence is per connector, which fits one CLI login. A future connector with per-model entitlements would need finer evidence. | `RouteAvailability` and `routeHealth` design. |

## 4. Known limits

- A route reported `ready` proves that Honeycomb can launch the CLI. It does not prove account
  entitlement, model access or quota.
- `auth-required` is evidence from a recent failed attempt. A fresh data folder cannot know about
  a sign-in problem until an attempt fails.
- Runtime network access is local only. The endpoint is not exposed to other machines.
- A run interrupted by a full runtime stop is not resumed automatically. Start a new run.
- The MCP adapter is a thin client. It does not keep run state, so a client that exits loses
  nothing, but it must call `get_run` again to read the result.

## 5. Commands

    npm run build
    npm test
    node --test test/runtime-routing.test.mjs test/connector-discovery.test.mjs

Use the focused command while changing routing or discovery. Run the full suite before a release.
