import { app, dialog, shell } from "electron";
import { readFileSync } from "node:fs";
import type { AccountStatus } from "../shared/app-info.js";
import type { openAccounts } from "../service/accounts.js";
import { createGoogleSignIn, parseGoogleClient } from "../service/google-sign-in.js";
import type { Handle } from "./app-handlers.js";

/** The client file is added by whoever builds Honeycomb. Without it, the app works without accounts. */
export function loadGoogleSignIn() {
  let file;
  try {
    file = readFileSync(new URL("./google-client.json", import.meta.url), "utf8");
  } catch {
    return undefined;
  }
  try {
    return createGoogleSignIn({ client: parseGoogleClient(JSON.parse(file)), openBrowser: (url) => shell.openExternal(url) });
  } catch (error) {
    console.error("Google sign-in is not available", error);
    return undefined;
  }
}

export function accountStatus(accounts: ReturnType<typeof openAccounts>, google: ReturnType<typeof loadGoogleSignIn>): AccountStatus {
  const user = accounts.current();
  return { available: Boolean(google), ...(user && { user }), ask: Boolean(google) && !user && !accounts.skipped() };
}

export function registerAccountHandlers(options: {
  handle: Handle;
  accounts: ReturnType<typeof openAccounts>;
  google: ReturnType<typeof loadGoogleSignIn>;
  /** Refuses while a chat, workflow, setup or background run is active. */
  ensureIdle: (action: string) => Promise<void>;
  /** Whether anything was saved without an account. */
  hasData: () => boolean;
  /** Closes this data folder and starts again in the account's own. */
  reopen: () => Promise<void>;
}) {
  const { handle, accounts, google, ensureIdle } = options;
  const status = () => accountStatus(accounts, google);

  handle("sign-in", async (_request, window) => {
    if (!google) throw new Error("Google sign-in is not set up in this copy of Honeycomb.");
    if (accounts.current()) throw new Error("Sign out first.");
    await ensureIdle("signing in");
    const cancel = () => google.cancel();
    window.once("closed", cancel);
    const identity = await google.start().finally(() => window.off("closed", cancel));
    if (!identity || window.isDestroyed()) return status();
    if (window.isMinimized()) window.restore();
    window.focus();
    await ensureIdle("signing in");

    let keepData = false;
    if (!accounts.isKnown(identity.subject)) {
      keepData = true;
      if (options.hasData()) {
        const { response } = await dialog.showMessageBox(window, {
          type: "question", title: "Sign in",
          message: `Add the chats already on this computer to ${identity.email}?`,
          detail: "This includes the projects, workflows, settings and API keys saved here. If you start empty, they stay on this computer and are there again when nobody is signed in.",
          buttons: ["Cancel", "Start empty", "Add them"], defaultId: 2, cancelId: 0,
        });
        if (response === 0 || window.isDestroyed()) return status();
        await ensureIdle("signing in");
        keepData = response === 2;
      }
    }
    accounts.signIn(identity, keepData);
    if (accounts.folder() !== app.getPath("userData")) await options.reopen();
    return status();
  });
  handle("cancel-sign-in", () => google?.cancel());
  handle("skip-sign-in", () => {
    accounts.skip();
    return status();
  });
  handle("sign-out", async (_request, window) => {
    const user = accounts.current();
    if (!user) return status();
    await ensureIdle("signing out");
    const { response } = await dialog.showMessageBox(window, {
      type: "question", title: "Sign out", message: `Sign out of ${user.email}?`,
      detail: "Honeycomb restarts. This account's chats stay on this computer and open again when you sign back in. They are not encrypted, so someone else using this computer account could still find the files.",
      buttons: ["Cancel", "Sign out"], defaultId: 1, cancelId: 0,
    });
    if (response !== 1 || window.isDestroyed()) return status();
    await ensureIdle("signing out");
    accounts.signOut();
    await options.reopen();
    return status();
  });
}
