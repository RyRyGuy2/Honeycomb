/** Keys with a recognizable shape. Matching one is almost never a mistake. */
const KEYS: ReadonlyArray<readonly [label: string, pattern: RegExp]> = [
  ["a private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g],
  ["an Anthropic key", /\bsk-ant-[\w-]{16,}/g],
  ["an OpenRouter key", /\bsk-or-[\w-]{16,}/g],
  ["a Stripe key", /\b(?:sk|rk)_live_\w{16,}/g],
  ["an API key", /\bsk-(?=[\w-]*\d)[\w-]{16,}/g],
  ["a GitHub token", /\b(?:gh[posru]|github_pat)_\w{16,}/g],
  ["a GitLab token", /\bglpat-[\w-]{16,}/g],
  ["a Google API key", /\bAIza[\w-]{35}/g],
  ["a Google client secret", /\bGOCSPX-[\w-]{20,}/g],
  ["a Google access token", /\bya29\.[\w-]{20,}/g],
  ["an AWS access key", /\b(?:AKIA|ASIA)[A-Z2-7]{16}\b/g],
  ["a Slack token", /\bxox[abeoprs]-[\w-]{10,}/g],
  ["a Hugging Face token", /\bhf_[A-Za-z0-9]{30,}/g],
  ["a Groq key", /\bgsk_[A-Za-z0-9]{20,}/g],
  ["an xAI key", /\bxai-[A-Za-z0-9]{20,}/g],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}\b/g],
  ["a sign-in token", /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g],
];

/** Text that names a secret next to its value. This also matches ordinary code, so it is only for logs and errors. */
const NAMED: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bsk-[\w-]{16,}/g, "[redacted]"],
  [/(\b[A-Za-z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|SECRET|PASSWORD|CLIENT[_-]?SECRET)\b\s*[=:]\s*)(["']?)[^\s"',]{4,}\2/gi,
    "$1$2[redacted]$2"],
  [/(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, "$1[redacted]"],
  // A connection string with a password in it.
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s/@]+@/gi, "$1[redacted]@"],
];

/** `sk-xxxxxxxx` and `AKIA…EXAMPLE` stand for a key in documentation. */
function isPlaceholder(match: string) {
  return /example|placeholder|your[-_]/i.test(match) || new Set(match.slice(-16)).size < 6;
}

/** Says what kind of key is in the text, such as "a GitHub token". */
export function findKey(text: string) {
  return KEYS.find(([, pattern]) => (text.match(pattern) ?? []).some((match) => !isPlaceholder(match)))?.[0];
}

/** What kind of key the changes add. Removing one is not a problem. */
export function findKeyInPatch(patch: string) {
  return findKey(patch.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1)).join("\n"));
}

/** Removes recognizable keys and leaves everything else as it was. */
export function redactKeys(text: string) {
  let value = text;
  for (const [, pattern] of KEYS) value = value.replace(pattern, "[redacted]");
  return value;
}

/** Removes anything that looks like a credential, for errors, logs and checkpoints. */
export function redactSecrets(text: string) {
  let value = redactKeys(text);
  for (const [pattern, replacement] of NAMED) value = value.replace(pattern, replacement);
  return value;
}
