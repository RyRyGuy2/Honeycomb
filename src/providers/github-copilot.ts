import type { ProviderAdapter } from "./types.js";

const authTokens = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];
const options = [
  "--no-auto-update", "--silent", "--mode=interactive", "--no-custom-instructions",
  "--disable-builtin-mcps", "--no-ask-user", "--disallow-temp-dir", "--sync-session=off",
];
const REVIEW_PROMPT = "Review the project and report your findings without changing files.\n\n";
const CHAT_PROMPT = "Answer the following directly without tools.\n\n";
const EDIT_PROMPT = "You are editing inside a dedicated Git worktree created by Honeycomb. The working directory is that worktree. Make the requested change there only, run focused tests when they help verify it, then summarize what changed. Do not modify any other checkout.\n\n";

export const githubCopilot: ProviderAdapter = {
  id: "github-copilot",
  name: "GitHub Copilot CLI",
  executableName: "copilot",
  npmLaunchers: [["@github", "copilot", "npm-loader.js"]],
  override: "HONEYCOMB_GITHUB_COPILOT_PATH",
  authEnvironment: [...authTokens, "COPILOT_HOME", "COPILOT_GH_HOST", "GH_HOST"],
  secretEnvironment: authTokens,
  probeEnvironment: { COPILOT_AUTO_UPDATE: "false" },
  requiredHelpFlags: [...options.map((option) => option.replace(/=.*/, "")), "--available-tools", "--allow-tool", "--deny-tool"],
  parseVersion(output) {
    return output.match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?=\s|$|\.(?:\s|$))/i)?.[1];
  },
  command(prompt, model, _version, mode, effort) {
    const chat = mode === "chat";
    // Editing runs in Honeycomb's own worktree, so the CLI may change files there and run
    // focused commands. URL access and the agent's stored memory stay denied.
    const edit = mode === "edit";
    return {
      args: [...options,
        ...(edit
          ? ["--allow-tool=read,write,shell", "--deny-tool=url,memory"]
          : ["--deny-tool=shell,write,url",
            ...(chat
              ? ["--available-tools=ask_user", "--deny-tool=read"]
              : ["--available-tools=view,grep,glob", "--allow-tool=read"])]),
        ...(model ? ["--model=" + model] : []), ...(effort ? ["--effort=" + effort] : [])],
      input: (chat ? CHAT_PROMPT : edit ? EDIT_PROMPT : REVIEW_PROMPT) + prompt,
    };
  },
  decode() {
    // Silent text output is captured on process completion.
  },
  diagnoseStderr(stderr) {
    if (/no authentication information|authentication failed|not (?:logged|signed) in|\bcopilot login\b/i.test(stderr)) {
      return "Run copilot login in a terminal to sign in to GitHub Copilot, then try again.";
    }
  },
};
