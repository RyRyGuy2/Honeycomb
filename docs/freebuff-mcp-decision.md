# Freebuff MCP: decision

Status: manual handoff stays. No Freebuff MCP adapter is shipped, and no flag for one is on.

## Decision

Honeycomb keeps the manual Freebuff handoff. It copies the task, opens the terminal, and waits
for the reply the owner pastes back. Honeycomb does not start Freebuff, drive its interface, or
read its account state.

This decision covers Honeycomb driving Freebuff as a connector. It does not stop the owner from
using Honeycomb's MCP server from a Freebuff session the owner starts. That is Freebuff acting as
an MCP client of Honeycomb; see [MCP setup](mcp-setup.md#freebuff).

## Why an adapter is not shipped

1. No verified vendor authorization. Freebuff's terms, retrieved on 15 December 2026, prohibit
   operating its products with scripts, bots, headless browsers, autonomous agents, wrappers,
   custom clients or other third-party software, and require a human to start each session and
   remain present. The freebuff.ai text (effective 2 September 2026) sets these limits; the
   freebuff.com revision (effective 26 December 2026) adds an express ban on reselling, renting,
   proxying, relaying or otherwise providing access. No written permission for a third-party
   bridge was found. See [provider account terms](provider-account-terms.md).
2. Worktree scoping is not verified. The design needs one writer per worktree and a stop that
   is confirmed before any route switch. Freebuff did not show how it stops a running task or
   which folder it writes to.
3. Model truthfulness is not verified. A route must report the model that actually runs. A
   Freebuff bridge could not confirm that.
4. An adapter would need a stable machine interface. The terminal flow is a human interface,
   and it changes without notice.

## What would change the decision

- Written vendor permission for a local bridge.
- A documented, stable local API, with a stop call and a per-task folder scope.
- A model ID that the service reports for each task, which Honeycomb can show as evidence.

Until then, the manual handoff is the supported path. The routing policy still lists Freebuff
as a manual route, and Smart never launches it without the owner.

## Flag

No Freebuff automation flag exists. Adding one later must default to off, and it must stay off
until every blocker above is cleared.
