/** Verified public offers, not account balances. Refresh these notes when the linked terms change. */
export const freeAgentCatalog = {
  darce: {
    name: "Darce", installCommand: "npm install -g darce-cli", installUrl: "https://darce.dev/docs/getting-started",
    signIn: "Run darce signup or darce login in a terminal. Honeycomb supports editing workers with Darce's auto approval mode; actions requiring interactive approval are declined.",
    allowance: "Free accounts receive a daily allowance resetting every 24 hours. Model eligibility and remaining balance come from your account, not an assumed full budget.",
    source: "https://darce.dev/pricing", checkedAt: "2026-12-04",
  },
  cursor: {
    name: "Cursor / Grok Build", installCommand: "", installUrl: "https://docs.grok.com/build/whats-new",
    signIn: "Install the current Grok Build CLI, or migrate cursor-agent with cursor-agent update --channel grok, then run grok login. Honeycomb uses the current ACP interface for editing workers; legacy Cursor CLI flags are not supported.",
    allowance: "Free plan has limited agent usage. Confirm the CLI entitlement in your account; paid API keys are separate and are not used by this adapter.",
    source: "https://cursor.com/pricing", checkedAt: "2026-12-04",
  },
  devin: {
    name: "Devin CLI", installCommand: "", installUrl: "https://cli.devin.ai/",
    signIn: "Install Devin CLI and run devin auth login. Honeycomb supports editing workers with Smart permissions. Choose an explicit model to override the CLI default; CLI eligibility and model pricing must be checked in your account.",
    allowance: "Desktop advertises a light free agent quota; a recurring free CLI entitlement is unconfirmed. Promotional free models may expire. Do not count this as a guaranteed free CLI pool.",
    source: "https://devin.ai/pricing", checkedAt: "2026-12-04",
  },
  kilo: {
    name: "Kilo Code", installCommand: "npm install -g @kilocode/cli", installUrl: "https://kilo.ai/docs/code-with-ai/platforms/cli",
    signIn: "Run kilo, sign in, and select Auto Free or a model marked free with /models. Select a free background model too.",
    allowance: "Free-model pool; availability and upstream rate limits vary. Paid models are separate.",
    source: "https://kilo.ai/docs/getting-started/using-kilo-for-free", checkedAt: "2026-12-04",
  },
  kiro: {
    name: "Kiro CLI", installCommand: "", installUrl: "https://kiro.dev/docs/getting-started/installation/",
    signIn: "Install Kiro CLI 3.3 or newer and run kiro-cli login. Free accounts use the stored login; API-key access requires a paid plan.",
    allowance: "Kiro Free includes 50 credits/month. Check your account for the actual remaining balance.",
    source: "https://kiro.dev/pricing/", checkedAt: "2026-12-04",
  },
  codebuddy: {
    name: "CodeBuddy Code", installCommand: "npm install -g @tencent-ai/codebuddy-code", installUrl: "https://www.codebuddy.ai/docs/cli/installation",
    signIn: "Run codebuddy and complete sign-in. CLI, IDE, and other CodeBuddy products share the account's credits.",
    allowance: "Free account credits are shared across CodeBuddy products. Trial and paid-plan credits are separate; verify CLI eligibility in your account.",
    source: "https://www.codebuddy.ai/docs/ide/Account/credits", checkedAt: "2026-12-04",
  },
  junie: {
    name: "Junie CLI", installCommand: "", installUrl: "https://junie.jetbrains.com/docs/junie-cli.html",
    signIn: "Run junie, sign in with a JetBrains account and select Junie Lite with /model. API-key authentication does not include Lite. Junie Local is another option on supported hardware.",
    allowance: "Junie Lite: free baseline with capacity limits, no published numeric quota. Current published offer ends December 31, 2026.",
    source: "https://junie.jetbrains.com/docs/junie-lite.html", checkedAt: "2026-12-04",
  },
  cline: {
    name: "Cline CLI", installCommand: "npm install -g cline", installUrl: "https://docs.cline.bot/usage/cli-overview",
    signIn: "Run cline auth, then select a model tagged FREE under Cline in /settings. Honeycomb supports Cline for editing tasks only, not as the coordinator or a read-only reviewer.",
    allowance: "Rotating free-model promotions with usage caps. CLI access is supported; the Cline API does not include free-model usage.",
    source: "https://docs.cline.bot/getting-started/free-models", checkedAt: "2026-12-04",
  },
} as const;

export type FreeAgentId = keyof typeof freeAgentCatalog;
export const freeAgentNames = { kilo: freeAgentCatalog.kilo.name, kiro: freeAgentCatalog.kiro.name,
  codebuddy: freeAgentCatalog.codebuddy.name, junie: freeAgentCatalog.junie.name, cline: freeAgentCatalog.cline.name,
  darce: freeAgentCatalog.darce.name, cursor: freeAgentCatalog.cursor.name, devin: freeAgentCatalog.devin.name };
export function isEditOnlyAgent(id: unknown) { return id === "cline" || id === "darce" || id === "cursor" || id === "devin"; }
export function isFreeAgentId(id: unknown): id is FreeAgentId {
  return typeof id === "string" && Object.hasOwn(freeAgentCatalog, id);
}
