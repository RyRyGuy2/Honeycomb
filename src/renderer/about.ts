import type { AccountStatus, AppInfo, BackupStatus, LegalDocument } from "../shared/app-info.js";
import { messageOf } from "./dom.js";
import type { Notice } from "./settings.js";
import { createSignal, flushChanges } from "./signal.js";
import { api } from "./state.js";

/** Backups, updates, help and the first-run list. */
export const aboutSignal = createSignal();
export const about = {
  info: undefined as AppInfo | undefined,
  backup: undefined as BackupStatus | undefined,
  passphrase: "",
  repeated: "",
  restorePassphrase: "",
  /** The section whose action is running. */
  busy: undefined as Section | undefined,
  notices: { data: { text: "" }, updates: { text: "" }, help: { text: "" }, account: { text: "" } } as Record<Section, Notice>,
  legal: undefined as { name: LegalDocument; text: string } | undefined,
  /** The version whose notice was closed. A required update cannot be closed. */
  closedUpdate: "",
};
type Section = "data" | "updates" | "help" | "account";
const { changed } = aboutSignal;

export function editAbout(change: Partial<Pick<typeof about, "passphrase" | "repeated" | "restorePassphrase" | "closedUpdate">>) {
  Object.assign(about, change);
  changed();
}

/** Runs one action at a time and shows its result in its own section. No text means it was cancelled. */
async function act(section: Section, working: string, action: () => Promise<string>, failure: string) {
  if (about.busy) return;
  about.busy = section;
  about.notices[section] = { text: working };
  changed();
  try {
    about.notices[section] = { text: await action() };
  } catch (error) {
    about.notices[section] = { text: messageOf(error, failure), error: true };
  } finally {
    about.busy = undefined;
    changed();
  }
}

export async function startAbout() {
  try {
    about.info = await api.appInfo();
    changed();
    about.info.updates = await api.checkUpdates(false);
    changed();
  } catch { /* The page shows its own message when it is opened. */ }
}

export function loadAbout() {
  if (!about.info) void startAbout();
  void api.backupStatus().then((status) => { about.backup = status; changed(); })
    .catch((error) => { about.notices.data = { text: messageOf(error, "Could not read backup settings."), error: true }; changed(); });
}

export function enableBackups() {
  if (about.passphrase !== about.repeated) {
    about.notices.data = { text: "The two passphrases are different.", error: true };
    return changed();
  }
  void act("data", "Making the first backup…", async () => {
    const status = await api.enableBackups(about.passphrase);
    if (!status) return "";
    about.backup = status;
    about.passphrase = about.repeated = "";
    return "Backups are on. Keep the passphrase somewhere safe: without it, nobody can open a backup.";
  }, "Could not turn on backups.");
}

export function backUpNow() {
  void act("data", "Backing up…", async () => {
    about.backup = await api.backUpNow();
    return "Backup saved.";
  }, "Could not back up.");
}

export function disableBackups() {
  void act("data", "", async () => {
    about.backup = await api.disableBackups();
    return "Backups are off. The files already made are still in your folder.";
  }, "Could not turn off backups.");
}

export function restoreBackup() {
  void act("data", "Opening the backup…", async () => {
    const restarting = await api.restoreBackup(about.restorePassphrase);
    if (!restarting) return "";
    about.restorePassphrase = "";
    return "Restarting Honeycomb…";
  }, "Could not restore the backup.");
}

export function exportData() {
  void act("data", "", async () => await api.exportData() ? "Your data was exported. The file is readable by anyone who has it." : "", "Could not export your data.");
}

export function checkUpdates() {
  void act("updates", "Checking…", async () => {
    const updates = await api.checkUpdates(true);
    if (about.info) about.info.updates = updates;
    return updates.available ? "" : "No newer version is published.";
  }, "Could not check for updates.");
}

export function setUpdateChecks(automatic: boolean) {
  void act("updates", "", async () => {
    const updates = await api.setUpdateChecks(automatic);
    if (about.info) about.info.updates = updates;
    return "";
  }, "Could not save the update setting.");
}

export function openReleasePage() {
  void act("updates", "", async () => { await api.openReleasePage(); return ""; }, "Could not open the download page.");
}

export function copyDiagnostics() {
  void act("help", "", async () => {
    await api.copyDiagnostics();
    return "Copied. Read it before you share it: error messages can mention file names.";
  }, "Could not copy the details.");
}

export function openDataFolder() {
  void act("help", "", async () => { await api.openDataFolder(); return ""; }, "Could not open the data folder.");
}

export function reportProblem() {
  void act("help", "", async () => { await api.reportProblem(); return ""; }, "Could not open the report page.");
}

const legalDialog = () => document.getElementById("legal-dialog") as HTMLDialogElement | null;

export function closeLegal() {
  legalDialog()?.close();
}

export async function openLegal(name: LegalDocument) {
  try {
    about.legal = { name, text: await api.legalDocument(name) };
    changed();
    flushChanges();
    legalDialog()?.showModal();
  } catch (error) {
    about.notices.help = { text: messageOf(error, "Could not open the document."), error: true };
    changed();
  }
}

/** Signing in or out may restart Honeycomb with the account's own data. */
function changeAccount(action: () => Promise<AccountStatus>, failure: string) {
  void act("account", "", async () => {
    const account = await action();
    if (about.info) about.info.account = account;
    return "";
  }, failure);
}

export const signIn = () => changeAccount(api.signIn, "Google sign-in did not finish. Try again.");
export const skipSignIn = () => changeAccount(api.skipSignIn, "Could not save your choice. Try again.");
export const signOut = () => changeAccount(api.signOut, "Could not sign out.");
export const cancelSignIn = () => void api.cancelSignIn().catch(() => {});

/** Returns an error message, or nothing once it is saved. */
export async function acceptTerms() {
  try {
    await api.acceptTerms();
    if (about.info) about.info.agreed = true;
    changed();
    return "";
  } catch (error) {
    return messageOf(error, "Could not save your answer. Try again.");
  }
}

export function dismissWelcome() {
  if (about.info) about.info.welcomed = true;
  changed();
  void api.dismissWelcome().catch(() => {});
}
