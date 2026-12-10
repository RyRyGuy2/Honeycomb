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

A restart keeps the same token, so you configure the client once. Delete `mcp-token` while the
app is closed to force a new token, then update the client.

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

Codex asks for approval before a tool that starts or reports work (`start_run`,
`report_failure`). The read tools (`list_routes`, `select_route`, `scope_project`) run without a
prompt, because the server marks them read-only. In `codex exec` nobody can answer an approval
prompt, so a run start fails with "MCP tool call requires approval". Use the interactive CLI and
accept the prompt, or pass `--approve-for-me`.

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

Checked on 2026-12-10 against the running app and `codex-cli 0.172.0`:

- `codex mcp add` wrote the entry, and `codex mcp get honeycomb` shows it.
- A plain stdio client listed all five tools and read the routes.
- Codex called `list_routes` with no approval prompt and printed three route IDs.
- Codex called `scope_project` and `start_run` with `--approve-for-me`. The run finished in the
  app with status `completed`.
- A second call with the same `requestId`, from a new Codex session, returned the same run ID
  and started no new run.
- A restart of the app kept the same token, so the Codex entry stayed valid.

Under `codex exec` with the default approval policy, `start_run` fails with "MCP tool call
requires approval". The read tools work there, and the run starts with `--approve-for-me`.
Codex also waits for stdin when it is a pipe; add `< /dev/null` to a scripted `codex exec`.

Not checked: Claude Code, and any provider account beyond the local Codex login.
