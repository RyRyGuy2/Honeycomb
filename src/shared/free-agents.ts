/** Verified public offers, not account balances. Refresh these notes when the linked terms change. */
export const freeAgentCatalog = {
  nous: {
    name: "Nous Portal via Hermes", installCommand: "", installUrl: "https://hermes-agent.nousresearch.com/docs/getting-started/installation",
    signIn: "Install Hermes, then connect Nous Portal in Quick setup. Choose the Free plan and a model marked :free. Honeycomb uses Hermes as an editing worker.",
    allowance: "Uses your Nous Portal account, shared with Hermes and other clients. Honeycomb currently tracks connector budgets separately; check the Portal for total usage. Free models may change.",
    source: "https://hermes-agent.nousresearch.com/docs/guides/run-nemotron-3-ultra-free", checkedAt: "2026-12-04",
  },
  hermes: {
    name: "Hermes Agent", installCommand: "", installUrl: "https://hermes-agent.nousresearch.com/docs/getting-started/installation",
    signIn: "Install Hermes, then run hermes setup and choose your provider and model. Honeycomb supports editing workers only. Windows native installations are detected in the Hermes bin directory.",
    allowance: "The free welcome model is a limited onboarding offer. Other providers or local models have their own limits and may be paid; Hermes does not create independent quotas.",
    source: "https://hermes-agent.nousresearch.com/docs/getting-started/quickstart", checkedAt: "2026-12-04",
  },
  vibe: {
    name: "Mistral Vibe", installCommand: "uv tool install mistral-vibe", installUrl: "https://docs.mistral.ai/getting-started/quickstarts/vibe-code/install-cli",
    signIn: "Run vibe --setup and sign in with Mistral. For automation, use the special key from Code → Vibe CLI; generic Studio API keys do not include free API usage. Honeycomb supports editing workers only.",
    allowance: "Free mode includes a monthly Vibe allowance. Its size and remaining usage come from your account; paid API access and overage are separate.",
    source: "https://docs.mistral.ai/admin/billing-usage/usage-limits/", checkedAt: "2026-12-04",
  },
  omi: {
    name: "Omi CLI", installCommand: "npm install -g @builditomi/cli", installUrl: "https://cli.builditomi.com/docs",
    signIn: "Run omi login and approve the device sign-in in your browser. Honeycomb supports editing workers only. Check omi usage for the account's five-hour and weekly windows.",
    allowance: "The unified Free plan includes limited CLI usage without a card. Exact allowance and reset windows must be checked in your account; no fixed prompt count is assumed.",
    source: "https://cli.builditomi.com/pricing", checkedAt: "2026-12-04",
  },
  alysis: {
    name: "Alysis Code", installCommand: "uv tool install alysis-code", installUrl: "https://github.com/AlysisAi/AlysisCode/blob/main/docs/quickstart.md",
    signIn: "Run alysis login and connect your Alysis account. Honeycomb supports editing workers only; choose an account-hosted model or explicitly configure another provider.",
    allowance: "Published Free plan: 50 credits per 30 days, with 10-credit five-hour and 25-credit weekly limits. Account eligibility and remaining balance require sign-in.",
    source: "https://alysiscode.com/pricing", checkedAt: "2026-12-04",
  },
  clixad: {
    name: "Clixad", installCommand: "npm install -g clixad", installUrl: "https://clixad.io/docs/install/",
    signIn: "Run clixad login and sign in with GitHub. Early beta accounts may be waitlisted. Honeycomb supports Chat and read-only review; Clixad's headless mode refuses edits, shell commands, and MCP tools.",
    allowance: "Budget models have a daily 60,000-credit allowance, resetting at 00:00 UTC. These are Clixad credits, not tokens or prompt counts; premium models and overage are separate.",
    source: "https://clixad.io/docs/faq/", checkedAt: "2026-12-04",
  },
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
  darce: freeAgentCatalog.darce.name, cursor: freeAgentCatalog.cursor.name, devin: freeAgentCatalog.devin.name,
  vibe: freeAgentCatalog.vibe.name, omi: freeAgentCatalog.omi.name, alysis: freeAgentCatalog.alysis.name, clixad: freeAgentCatalog.clixad.name, hermes: freeAgentCatalog.hermes.name, nous: freeAgentCatalog.nous.name };
export function isEditOnlyAgent(id: unknown) {
  return id === "cline" || id === "darce" || id === "cursor" || id === "devin" || id === "vibe" || id === "omi" || id === "alysis" || id === "hermes" || id === "nous";
}
export function isFreeAgentId(id: unknown): id is FreeAgentId {
  return typeof id === "string" && Object.hasOwn(freeAgentCatalog, id);
}
