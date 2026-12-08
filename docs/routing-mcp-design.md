# Honeycomb ranked routing and MCP — design record

Status: proposed, not implemented. The full plan is the source for scope and acceptance
criteria. This record holds only the decisions the implementation depends on.

## Decisions

- Build the deterministic route registry, resolver and fallback before the MCP server.
  The MCP server is a bridge to the same service, not a second orchestrator.
- One Honeycomb service owner holds the run store and worktree leases. The MCP bridge is a
  stdio client of a per-user local IPC endpoint and never opens its own copy of app data.
- Exact model IDs, dynamic routers and canonical verified equivalents are separate identities.
  A dynamic router is never accepted for an exact-model policy.
- Quota is scoped to a verified account pool. Two routes on one pool share one balance. Two
  connectors are not two balances unless verified.
- A worktree has one writer. Before a route switch the old writer is terminated and confirmed
  gone, and the lease is released only after that. Ambiguous launches become interrupted and
  are reconciled, not replayed.
- Usage is counted once per attempt. Replacement attempts are new records; the failed attempt
  stays visible.
- Freebuff automation is gated on verified worktree scoping, model truthfulness, stop
  behavior and a permitted interface. Otherwise the manual handoff remains.
- Codex: keep the working subprocess adapter. Probe App Server as an optional capability.
  The removed `codex mcp-server` command is not used.

## Likely modules (to confirm against the tree before adding each)

- `src/shared/model-routes.ts`, `src/shared/routing-policy.ts`, `src/shared/route-failures.ts`
- `src/service/route-registry.ts`, `route-selection.ts`, `route-handoff.ts`
- `src/mcp/` for the stdio bridge

## Current code anchors

- `src/service/smart-routing.ts`: `smartCandidates` sorts `left===0`, `manualRank`,
  `backendLimited`, `rank`, then `position`. Billing and availability are ahead of connector
  order, so this is not a strict user-defined chain.
- `src/service/worktree.ts:426`: the apply path, using local `send-pack` to `.`.
- `src/main/index.ts:66-96`: the renderer resource table, which lacks `/shared/continuous.js`.

## Open items

- Freebuff bridge candidates and their terms are unverified.
- Claude Code MCP flags and Codex App Server protocol are unverified against installed versions.
