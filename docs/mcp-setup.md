# Honeycomb MCP setup

Honeycomb exposes one stdio MCP server. It is a client of the running Honeycomb app: it never
opens its own copy of the run store, the worktree leases or the usage ledger. Every request goes
to the app's per-user local endpoint.

## Build first

    npm run build

The entry point is `dist/mcp/server.js`. It needs no Electron and it is safe to start as a plain
Node program. Protocol messages use stdout only; every diagnostic goes to stderr.

## Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `HONEYCOMB_MCP_TOKEN` | Yes | The per-user token the app issues. Without it the server exits with code 1 and a message on stderr. |
| `HONEYCOMB_MCP_ENDPOINT` | No | The per-user endpoint path. Defaults to the named pipe `\\.\pipe\honeycomb-mcp-<hash>` on Windows, or a socket in the temp folder elsewhere. |
| `HONEYCOMB_MCP_OWNER` | No | The owner ID the app uses for this client. Defaults to `local-user`. |

The app starts the bridge when it opens. It writes the token to `mcp-token` in its app-data
folder, and it prints the endpoint path to stderr. Copy the token from that file into the
client's environment. The bridge stays off when its listener or token cannot be created; the
app log then says so.

Keep the token out of files you commit. Pass it through the client's environment setting.

## Tools

| Tool | Arguments | Result |
| --- | --- | --- |
| `list_routes` | none | Every route the app knows, with availability and billing. |
| `select_route` | `model?`, `needs?` | The route the saved policy would run. An exact model is binding. |
| `scope_project` | `path` | An opaque project ID for `start_run`. A folder outside the owner's allowed folders is refused. |
| `start_run` | `projectId`, `routeId`, `prompt`, `requestId` | A run. The same `requestId` returns the same run and never launches twice. |
| `report_failure` | `runId`, `text?`, `status?`, `cancelled?`, `timedOut?` | The failure decision the app recorded. |

Call `scope_project` before `start_run`. Reuse the same `requestId` on every retry.

## Codex

Checked on this machine against `codex-cli 0.172.0`. The installed CLI has `codex mcp add` with
the options `--url`, `--env KEY=VALUE` and `--` before the launch command:

    codex mcp add honeycomb ^
      --env HONEYCOMB_MCP_TOKEN=<token> ^
      -- node "C:\path\to\Honeycomb\dist\mcp\server.js"

Repeat `--env` for each extra variable. Then check the entry with `codex mcp list`.

The removed `codex mcp-server` command is not used anywhere in this project.

## Claude Code

The Claude Code CLI was not installed on this machine, so no command was run and no flag is
recorded here as verified. Give the client the values it needs for a stdio server:

- command: `node`
- argument: the absolute path to `dist/mcp/server.js`
- environment: `HONEYCOMB_MCP_TOKEN`, and `HONEYCOMB_MCP_ENDPOINT` if the app printed one

Check the `claude mcp add` syntax against the installed version with `claude mcp add --help`
before you write a snippet.

## Safety

- The launch command needs no shell. A project path with spaces is quoted by the client, not by
  a command line.
- Project IDs are opaque and bound to the owner that scoped them.
- A secret-looking field in any request is refused by name.
- Nothing here starts a second writer for one worktree. Stop the old run first.

## Live smoke results

None recorded. No account was used and no real provider was started. The fixture tests in
`test/mcp-worker.test.mjs` use a local fake MCP server only.
