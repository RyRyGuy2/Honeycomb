# Connector matrix

Date: 15 December 2026

This table lists what each Honeycomb connector adapter can do. It is a snapshot of the roles in
`src/shared/connector-roles.ts`, the single connector role registry. `test/connector-roles.test.mjs`
compares every row with that registry. The table describes the adapters in this repository, not
vendor claims and not proof of a live run.

**Live check:** every row is **Unverified (no dated live result in repository)**. A live check needs
a signed-in run on this machine with a recorded date, version, route and run ID. Record active
connector results in [docs/live-verification.md](./live-verification.md) when that file exists.
Roles: **Yes** = the adapter supports the role without a handoff, **No** = no path, **Manual** =
the user drives the provider through a handoff.

| Connector | Id | Group | Chat | Code review | Worktree edit | Live check |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | `codex` | CLI | Yes | Yes | Yes | Unverified (no dated live result in repository) |
| OpenCode | `opencode` | CLI | Yes | Yes | Yes | Unverified (no dated live result in repository) |
| Claude Code | `claude` | CLI | Yes | Yes | Yes | Unverified (no dated live result in repository) |
| Google Antigravity | `antigravity` | CLI | Yes | Yes | No | Unverified (no dated live result in repository) |
| GitHub Copilot CLI | `github-copilot` | CLI | Yes | Yes | Yes | Unverified (no dated live result in repository) |
| Freecode | `freecode` | Manual handoff | Manual only | No | Manual handoff | Unverified (no dated live result in repository) |
| Kilo Code | `kilo` | CLI | Yes | Yes | Yes | Unverified (no dated live result in repository) |
| Kiro CLI | `kiro` | CLI | Yes | Yes | Yes | Unverified (no dated live result in repository) |
| CodeBuddy Code | `codebuddy` | CLI | Yes | Yes | Yes | Unverified (no dated live result in repository) |
| Junie CLI | `junie` | CLI | Yes | Yes | Yes | Unverified (no dated live result in repository) |
| Cline CLI | `cline` | CLI | No | No | Yes | Unverified (no dated live result in repository) |
| Darce | `darce` | CLI | No | No | Yes | Unverified (no dated live result in repository) |
| Cursor / Grok Build | `cursor` | CLI | No | No | Yes | Unverified (no dated live result in repository) |
| Devin CLI | `devin` | CLI | No | No | Yes | Unverified (no dated live result in repository) |
| Mistral Vibe | `vibe` | CLI | No | No | Yes | Unverified (no dated live result in repository) |
| Omi CLI | `omi` | CLI | No | No | Yes | Unverified (no dated live result in repository) |
| Alysis Code | `alysis` | CLI | No | No | Yes | Unverified (no dated live result in repository) |
| Clixad | `clixad` | CLI | Yes | Yes | No | Unverified (no dated live result in repository) |
| Hermes Agent | `hermes` | CLI | No | No | Yes | Unverified (no dated live result in repository) |
| Nous Portal via Hermes | `nous` | CLI | No | No | Yes | Unverified (no dated live result in repository) |
| Freebuff | `freebuff` | Manual handoff | Manual handoff | Manual handoff | Manual handoff | Unverified (no dated live result in repository) |
| Microsoft Copilot for Windows | `windows-copilot` | Assistant | Yes | No | No | Unverified (no dated live result in repository) |
| Copilot Web | `copilot-web` | Assistant | Yes | No | No | Unverified (no dated live result in repository) |
| Chat connections | `chat:*` | Chat connection | Yes | No | No | Unverified (no dated live result in repository) |

The eight chat presets behind `chat:*` are Ollama, FreeLLMAPI, LM Studio, OpenRouter, Google Gemini
(API key), llama.cpp, vLLM and Custom OpenAI-compatible.

**Edit-only adapters:** Cline, Darce, Cursor / Grok Build, Devin, Mistral Vibe, Omi, Alysis Code,
Hermes Agent and Nous Portal via Hermes run editing tasks only. A `No` in Chat and Code review is
an adapter limit: their headless mode is edit-only or unverified for review. The UI must hide or
explain the unsupported role and must not offer these connectors as coordinators or reviewers.

**Manual handoffs:** Freebuff and Freecode stay manual handoffs. Honeycomb opens a worktree and
copies the prompt; it does not automate their terminals and does not import Freecode replies.

**No edit path:** Google Antigravity, Clixad, Microsoft Copilot for Windows, Copilot Web and the
chat presets cannot edit in a Honeycomb worktree. Clixad's headless mode refuses edits and tools.
