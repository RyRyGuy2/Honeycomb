# Security policy

## Report a problem

Do not describe a security problem in a public issue. Use [private reporting](https://github.com/RyRyGuy2/Honeycomb/security/advisories/new) instead. Say what you found, how to repeat it and which version you used. Never include a real API key.

Honeycomb is maintained by volunteers. We will confirm the problem, fix it, and publish a notice with the fixed version. Only the latest version gets fixes.

## If one of your keys was exposed

1. Cancel the key on its provider's website. Deleting it from a chat or a file is not enough.
2. Make a new one and enter it in Connectors.
3. If it was committed to Git, treat it as public even if you removed it later.

## How keys are protected

- API keys are encrypted with the operating system's credential protection (DPAPI on Windows) and are never sent back to the window. There is no unencrypted fallback.
- A key is only sent to the address it was saved for. Changing the address requires entering the key again, redirects are refused, and internet addresses must use HTTPS.
- Each connector receives only its own key variables.
- Common key formats trigger a warning before a chat message is sent or an agent's changes are applied, and are removed from logs, errors, checkpoints and exports.
- Installed copies ignore Node debugging options and load only the packaged app code.

Harmful software running in your own computer account can still read Honeycomb's data and use its keys. See the [security review](docs/security-review.md) for the known limits.
