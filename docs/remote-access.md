# Honeycomb Remote

Honeycomb Remote lets an owner start, follow and finish work from a phone while the computer stays the execution host. Providers, credentials, repositories, worktrees, usage records and durable state never leave that computer. Closing the phone app does not cancel work the computer already accepted; a powered-off computer is simply unavailable.

This document describes what is implemented in this repository and what is not.

## What is implemented

| Area | Status |
| --- | --- |
| Loopback gateway (HTTP + WebSocket on `127.0.0.1`) | Implemented, off by default |
| Device pairing with a one-time invitation and P-256 key proof | Implemented |
| Per-device project grants and access tiers | Implemented |
| Authorized snapshot, run detail, review, usage | Implemented |
| Typed commands with durable idempotency | Implemented |
| Event stream with cursor replay and resync | Implemented |
| Static PWA: Home, Chats, Graphs, Review, More | Implemented |
| Pairing, connect, reconnect and honest connection states | Implemented |
| GitHub Pages workflow and gateway-hosted same-origin bundle | Implemented |
| Checkpoint resume from the phone | Not implemented: export and resume stay on the desktop |
| Managed tunnel helpers (Tailscale Serve, cloudflared) | Not implemented: the owner configures forwarding |
| Web Push notifications | Not implemented; the phone shows a foreground inbox |
| Graph definition editing from the phone | Not implemented |
| Remote provider setup, secret editing, factory reset | Deliberately desktop-only |

## The everyday flow

1. On the computer: **Settings → Remote access**, enter the app address, save, then **Enable Remote access**.
2. **Create a pairing link**. Honeycomb shows the link and a six-character code; open the link on the phone (there is no camera QR image yet, so the link is opened or pasted).
3. Compare the code on both screens, then choose the projects and access level on the computer and **Approve phone**.
4. On the phone: open the computer, pick a project and connector, and send a task.
5. Follow the streamed reply, then open **Review** to read the diff and apply it.

## Connection modes

### Test in a browser on the PC

1. Run `npm start` from the updated checkout.
2. Open **Settings → Remote access → Test on this computer**. No app address or tunnel is required. Honeycomb enables its real loopback gateway and opens a local pairing link in your default browser.
3. In the browser, choose a device name and pair. Return to Honeycomb, compare the code, select projects/access level, and approve the browser.
4. Use the browser as the remote client to start tasks, follow replies, and review changes. These are real agents and repositories, not simulated data; normal provider usage applies.
5. Keep Honeycomb running. Use **Disable Remote access** when finished; accepted work is not cancelled.

The URL is `http://127.0.0.1:<port>` (default 47823), which supports the browser's localhost secure-context APIs. The pairing link selects the actual listening port and uses the local app even if a Pages address or tunnel is already saved. Saved app/tunnel settings are preserved. If the port is occupied, choose a free local port and save before starting.

If a new pairing request is not visible when you return to Honeycomb, click **Refresh connections**. To repeat the automated localhost checks without running any provider tasks, run `npm run test:remote:local`.

This checks the PWA, pairing and real PC services on one machine. It does not test phone networking: a phone's localhost points to the phone itself. Use a supported HTTPS forwarding path for an actual phone test. Existing configured tunnels may still forward to the gateway while it is enabled; the local test does not manage or stop those tunnels.

### Connect from a phone

The gateway always listens on loopback. Reaching it from a phone needs a forwarding path, which the owner configures; Honeycomb never changes router or firewall rules.

| Mode | What it needs | Stability |
| --- | --- | --- |
| Tailscale Serve | Tailscale on the computer and the phone, HTTPS enabled for the tailnet | Stable private hostname while the configuration stands; no owned domain |
| Named Cloudflare Tunnel | A Cloudflare account, a domain managed there, and a published hostname | Stable public endpoint, protected by Honeycomb's own device authentication |
| Cloudflare Quick Tunnel | `cloudflared` and a temporary tunnel | Preview only: the hostname changes on restart |
| Same origin | The gateway's own address, `http://127.0.0.1:<port>` | Local only; useful for a first test on the computer |

A Quick Tunnel is not a stable browser-only product. A TLS-terminating provider ends TLS before the computer sees the request, so Honeycomb makes no claim of end-to-end encryption through that hop; the payload is authenticated by the device key, not encrypted by Honeycomb.

### Serving the phone app

`npm run build:pwa` writes `dist/remote-web`. The same files are published to GitHub Pages by `.github/workflows/pwa-pages.yml` and served by the gateway itself at its root path. The app is hash-routed, so a reload or a deep link works on static hosting, and the manifest uses relative `start_url`/`scope`, so a `/Honeycomb/` subpath deployment keeps working.

Enter the **full app address** (for example `https://owner.github.io/Honeycomb/`) in Remote access settings. The gateway allows only that address's origin, and the pairing link preserves the subpath.

Moving an installed app from a Pages origin to a gateway origin changes browser storage and the app's identity. Pair again on the new origin; a device private key is never exported to move it.

## Security model

- **Pairing** is a one-time, two-minute invitation. The computer stores only a hash of the secret, and the phone receives a separate receipt used to poll the claim. Claiming grants nothing until the owner approves it on the computer.
- **Device keys** are non-extractable P-256 keys generated with Web Crypto and kept in IndexedDB. Only the public key is sent.
- **Challenges** are 60 seconds and single-use, and are bound to the protocol version, computer id, device id, app origin, purpose and nonce. The signed bytes are identical on both sides and covered by a test.
- **Sessions** are 10 minutes, held in memory on the phone, and stored only as hashes on the computer. There is no reusable bearer credential in `localStorage`.
- **Events** authenticate in the first WebSocket frame, within five seconds. The token is never placed in the URL, and `Origin` is checked on the upgrade.
- **Grants** are checked for every request, every event and every replay. Revoking a device closes its sessions and its sockets at once; narrowing a grant closes the socket so no replayed history survives.
- **Commands** are allowlisted and typed. A phone may not send filesystem paths, provider secrets, shell commands or internal execution identity fields; those are refused rather than ignored.

Enforced boundaries: exact allowlisted origins, JSON body limits, per-device request limits, sanitized DTOs (no absolute paths), and `no-store` on every private response.

## Idempotency and recovery

Every mutation carries a client-generated command id. The intent is written to disk before any provider starts, and an identical retry returns the recorded outcome instead of running again. Reusing an id for different work is refused. If the phone loses the reply, it reads the operation back by id rather than resending the action.

If Honeycomb closes between accepting a command and recording its outcome, the operation becomes `unresolved` after a restart and is never replayed; the phone must check current state. Disconnecting is not stopping: stopping is its own authorized command and never touches unrelated work.

## Event stream

The phone takes an authorized snapshot first and subscribes from its watermark, so no update falls between the two and no replayed event is applied twice. A reconnect sends its last cursor and receives only what it missed; a cursor older than the retained buffer, a restart, or a revoked grant asks for a fresh snapshot instead. Each event is rechecked against the device's current grants, and a stream ends when its session expires or the device is revoked. Text arrives as deltas, not as a growing transcript.

## Verification status

Available automated checks:

- `npm run typecheck`, `npm run typecheck:pwa`
- `npm test`, including `test/remote-devices.test.mjs`, `test/remote-protocol.test.mjs` and `test/remote-gateway.test.mjs`, which pair a real key over the real HTTP routes, then check grant enforcement, revocation, idempotent retry, internal-field refusal, stale apply tokens and the pairing-link shape.
- `npm run test:remote:local` checks bundled local assets, pairing-field prefill and preservation during submission, approval/authentication, view-only grants, revocation, saved-setting preservation, actual listening-port selection and missing-build errors. These local-path checks pass; the broader remote suite still has outstanding fixture/protocol-test failures, so this is not a release-wide pass.

Not verified, and required before calling this release complete:

- A packaged Windows build paired with an actual Android browser, installed Android app, and iPhone Safari/home-screen app.
- A real Tailscale Serve or named Cloudflare Tunnel connection over cellular.
- Real provider runs, graph and Smart flows, and an actual reviewed apply from the phone.
- The published GitHub Pages URL, its service-worker update path, and cross-origin behaviour from that origin to a private endpoint on each target browser.

Screenshots or mocks do not prove a live connection; record the browsers, providers and forwarding mode used.

## Operating the computer

The computer must be on, awake, online and running Honeycomb. Honeycomb does not promise to override manual sleep, lid policy or power loss. Last seen is a timestamp, not evidence of whether the computer is asleep or powered off: the phone says **Cannot reach this computer** when the cause is unknown and offers power, app, network and tunnel checks.

Disabling Remote access closes the listener and the sockets without cancelling accepted work. Quitting Honeycomb follows the existing graceful stop and checkpoint rules, and interrupted work stays interrupted until someone deliberately resumes it.
