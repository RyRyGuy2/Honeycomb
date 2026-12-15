# Connector activity terminal — implementation plan

**Status:** Ready for implementation  
**Goal:** Give every Honeycomb connector a resizable panel on the right that shows what its current run is doing while the user sends a task and waits for a reply. Preserve Freebuff's interactive terminal experience.  
**Audience:** Freemilk or another developer implementing the feature.

## What the user should experience

1. Open the terminal button beside the chat heading. A right-side panel appears without covering the conversation or composer. The user can type and send a task with the panel open.
2. The panel follows the selected chat by default. It labels the connector, model when known, run status, and whether the display is **Live activity** or an **Interactive terminal**.
3. As the actual run progresses, show its available startup, tool-call, tool-result, output, error, and completion events. Distinguish a tool starting, completing, failing, and waiting for approval when the provider reports those states. Preserve useful command and result details when the provider supplies them and Honeycomb can safely display them.
4. Show a clear explanation when a connector provides limited or no tool-level activity. Do not invent output, imply that the model is idle because no event arrived, or present a generated activity view as the CLI's native terminal.
5. Keep Freebuff's existing interactive session, model/task copy flow, input, resizing, and reply handoff working in the same right-side area. An ordinary Chat or Code Freebuff handoff may still open the external terminal; do not claim it is already embedded.
6. Switching chats changes the selected run's display; simultaneous runs never share output. A user can select the relevant workflow step or runtime attempt where a run contains several workers.

## Core design decision

Use **one panel with two clearly labeled display modes**:

- **Live activity, read-only:** for existing automated CLI, RPC, HTTP, and desktop/web connectors. Observe the same run that Honeycomb already starts. Show the provider events and safe diagnostic output that are actually available. This is terminal-like, but it is not a pseudoterminal and does not accept keystrokes.
- **Interactive terminal:** for the existing Freebuff workflow handoff, using its real `node-pty`/xterm session and existing manual-input behavior. Keep Freecode's and ordinary Freebuff's current external-terminal behavior unless a separately verified embedded handoff is implemented later.

Do not start a second CLI to populate the panel. Do not move a headless JSON/JSON-RPC process into a PTY merely to make it look interactive: terminal mode can change its protocol, permissions, prompts, buffering, and lifecycle. Do not feed panel keystrokes into a headless CLI's protocol stdin. A full interactive mode for other providers is a separate, opt-in feature that requires per-provider support and must not silently replace automated runs.

The panel can show only what the connector and provider expose. It cannot promise every internal operation, hidden reasoning, or exact native terminal UI. Display that limitation in the panel when relevant.

## Current code and integration points

| Area | Current implementation | Work to do |
| --- | --- | --- |
| Panel shell | `src/renderer/index.html` (`freebuff-terminal-dialog`), `src/renderer/styles.css`, `src/renderer/smart.ts` | Generalize the existing right panel, resize handle, accessible tabs, and open/close control for activity views and Freebuff sessions. Keep Freebuff behavior intact. |
| Interactive Freebuff | `src/service/freebuff-session.ts`, `src/main/index.ts`, `src/main/preload.cts`, `src/renderer/smart.ts` | Reuse its PTY and input path only for actual interactive sessions. Keep pending-handoff visibility and close rules unless deliberately redesigned and tested. |
| Desktop runs | `src/service/runs.ts`, `Run` and `RunEvent` in `src/shared/contracts.ts`, `onRunChanged` in `src/main/preload.cts` | Reuse run IDs, revisions, and the existing event delivery. Extend events only where additional real provider details are needed. |
| Headless CLI streams | `src/service/process.ts`, `src/providers/stream.ts`, `src/providers/claude.ts`, individual adapters under `src/providers/` | Decode useful supported provider events without consuming or changing the primary stdout/parser. Preserve each adapter's existing launch arguments and safety policy. |
| JSON-RPC / ACP | `src/service/json-rpc.ts`, `src/providers/stream.ts` | Translate supported notifications and tool updates into activity events without forwarding protocol input or leaking initialization/authentication payloads. |
| HTTP and other chat | `src/providers/http-chat.ts` and the desktop/web Copilot integrations | Show the available request lifecycle, streamed answer, and errors. Explicitly say when tool activity is unavailable. |
| Background runtime | `src/runtime/executor.ts`, `src/runtime/service.ts`, `src/runtime/store.ts`, `src/runtime/ipc.ts`, `src/renderer/runtime-view.ts` | The runtime owns these runs separately from the desktop. Forward correlated activity from its executor, store bounded safe events, and retrieve them through authenticated runtime IPC. Do not assume desktop `Run` objects are canonical runtime state. |
| Connector setup | `src/renderer/connector-setup.ts` | This is a separate interactive setup terminal. Keep setup and login flows separate from run activity. |

## Connector coverage

Cover every connector already offered by Honeycomb, without claiming all emit the same information:

| Connector family | Panel behavior |
| --- | --- |
| Codex and OpenCode | Read-only activity from their existing app-server/ACP notifications. Show available command/tool titles, status, and safely bounded details; stream visible answer text. |
| Claude Code | Read-only activity from its existing headless stream and supported tool events; keep current tool and permission restrictions. |
| Google Antigravity and GitHub Copilot CLI | Read-only activity from their existing headless protocols. For Antigravity parse `step_update` tool information, errors, and response fragments where available; do not infer success solely from a tool reaching `DONE`. |
| Other supported headless agents, including Kilo, Kiro, CodeBuddy, Junie, Cline, Darce, Cursor/Grok, Devin, Vibe, Omi, Alysis, Clixad, Hermes and Nous | Use their current adapters and available structured events. If an adapter only returns a final plain-text response, show start, any safe diagnostics, the final result, and completion; say detailed tool activity is unavailable. Do not fake commands or modify worker capabilities. |
| Freebuff and Freecode | Preserve existing handoffs. Embedded Freebuff workflow sessions remain interactive; external handoffs clearly say they are external. Show available handoff status in the panel. |
| Ollama, OpenRouter, Gemini, LM Studio, llama.cpp, vLLM, FreeLLMAPI and custom HTTP chat | Show request lifecycle, streamed text when supported, and errors. Label tool activity unavailable unless the provider actually supplies it. Never expose API keys or authorization headers. |
| Microsoft Copilot for Windows and Copilot Web | Show the existing automation/handoff status and reply events. Do not claim a terminal exists or expose hidden browser state. |

Review the current connector catalog during implementation: use it as the source of truth, include newly added connectors, and give every selectable connector an explicit activity/fallback mapping. A route that cannot run in a particular mode should show that existing limitation rather than offering an unusable terminal.

## Implementation sequence

### 1. Generalize the panel without changing execution

- Extract reusable panel/tab/resize behavior from `src/renderer/smart.ts` into a focused module. Reuse the existing layout and Freebuff xterm view instead of adding a second competing sidebar.
- Add a **Live activity** view for the selected desktop run based on existing `Run.events`; follow `runId`, not the currently selected connector name. Reflect queued, running, completed, failed, stopped and no-run states using the existing run lifecycle.
- Keep keyboard-accessible tabs and resize handle, focus behavior, high-contrast/readable output, autoscroll only when already at the bottom, and reasonable narrow-window behavior. Hiding the read-only panel must never cancel a run. Preserve Freebuff's current handoff restrictions.
- Keep the main chat transcript, Send and Stop behavior, current scheduler, provider choice, permissions, timeout, and worktree behavior unchanged.

**Verify:** Open/close/resize the panel during a run; send with it open; switch chats and return; run two chats and confirm their events remain separate; complete, fail, and stop runs; verify the Freebuff handoff still works.

### 2. Add useful provider activity

- Define small typed activity additions only where existing `RunEvent` data is insufficient: source/provider, run ID, time and order, tool identity, lifecycle state, and bounded display text. Retain compatibility with saved runs that lack new fields.
- Extend `streamHeadlessCli`, `runJsonRpc`, Claude's decoder, and the relevant provider adapters to emit available meaningful progress. Preserve fragmented UTF-8/JSON handling and the original process parsers. Avoid duplicate start/finish events and avoid presenting intermediate response fragments as a completed answer.
- For Antigravity specifically, preserve `agent_response.text_delta`, inspect `tool_info` for supported command/result/error fields, report an actual tool error as failed, and distinguish an empty final response from a successful answer. Cover both `ACTIVE` and `DONE` events and missing/unknown fields.
- Do not blindly publish raw protocol messages, stdin, environment variables, credentials, authorization headers, local configuration, or full prompts. Sanitize before the event reaches IPC, persistence, copy, or export. Apply strict per-event and total size limits and visibly mark omissions/truncation. Tool output can still contain project-sensitive content; show only details needed for the user's run and respect existing access boundaries.
- If a provider does not emit tool details, emit only truthful lifecycle events. Show a short explanatory empty state.

**Verify:** Fixture-driven tests for JSON lines, RPC/ACP, Antigravity active/done/error and empty-result cases, streamed text, plain text, and unsupported detail. Check split chunks, malformed events, duplicate events, large output, secrets in candidate fields, cancellation, process failure, and unchanged final chat replies.

### 3. Support all execution origins

- Connect normal Chat/Code, workflow and Smart workflow steps, and graph agents to the same activity panel, keyed by run and, where applicable, workflow/graph step. Follow the selected conversation by default and allow the user to select another active step without mixing events.
- For runtime/MCP jobs, extend `src/runtime/executor.ts` to forward the existing run-service events to `src/runtime/service.ts` with an explicit runtime run/assignment/attempt identity. Establish that mapping before callbacks can fire, including the first `started` event; do not infer identity from a provider or model name. Retain ordering and handle concurrent attempts independently.
- Expose bounded, sanitized runtime activity through the authenticated runtime API and its existing cursor-based retrieval; ensure reconnect after desktop closure works with the runtime's durable ownership. Keep the event storage policy bounded and avoid persisting raw process output by default. Show when older events were truncated or unavailable.
- Historical desktop conversations should display activity already present in their saved records; do not promise recovery of live-only diagnostics that were not persisted. Runtime restart must preserve existing interrupted/recovery semantics and must never replay a provider process.

**Verify:** Two concurrent workflow/graph attempts and two runtime runs show only their own events; select different attempts; close and reopen the panel and desktop while a runtime run continues; reconnect with the event cursor; restart the runtime and confirm existing interruption behavior. Verify another owner or scoped worker cannot read unauthorized runtime activity.

### 4. Finish integration and documentation

- Complete the connector-family matrix above, including meaningful fallback states for non-terminal connectors and unavailable tool details.
- Document how to open the panel, what each mode means, why some connectors show less, and that Freebuff input is interactive while automated activity is read-only. Do not describe displayed tool output as a complete audit log.
- Check UI performance for rapid streaming: batch updates, limit memory/scrollback, and indicate dropped older content. Dispose listeners, observers and terminal instances when no longer needed.
- Run `npm run build` and focused tests for connectors, process/RPC decoding, run service, Freebuff sessions, runtime and renderer behavior; run the full suite when practical. On Windows, manually verify a signed-in headless connector and the existing Freebuff handoff. Record which live connectors were not available for testing.

## Security and lifecycle requirements

- Treat all provider output as untrusted text. Do not inject it as HTML or allow terminal escape sequences to invoke links, clipboard actions, or other side effects without the existing user-controlled policy. A read-only log can use plain text rather than xterm.
- Use the existing typed preload/IPC boundary and frame checks. The renderer must not gain a generic shell, arbitrary process launcher, filesystem access, or a way to attach to another run by guessing an ID.
- Do not turn interactive permissions on, change read-only/edit isolation, enable network access, or broaden tool permissions to improve the panel. A worktree remains distinct from an OS sandbox.
- Closing or hiding the read-only view does not terminate the underlying process; Stop remains the explicit run cancellation control. Freebuff's interactive lifecycle remains separate.
- Never assume that terminal output is free of secrets. Keep activity bounded, sanitize before transmission/storage, and do not automatically export or retain raw output. Make unavailable and redacted details obvious rather than implying a complete transcript.

## Done when

The user can open the right-side panel, send a task, and follow truthful live activity for every existing connector, with a clear fallback where detail is unavailable. Concurrent chats, workflows, and MCP/runtime attempts remain correctly attributed. Freebuff's existing interactive workflow still works. No second provider run is launched and existing permissions, cancellation, and worktree safeguards are preserved. Tests cover the mappings and the live checks state their limits.
