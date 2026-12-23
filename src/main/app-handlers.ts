import { app, clipboard, dialog, shell } from "electron";
import type { BrowserWindow } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppInfo, BackupStatus } from "../shared/app-info.js";
import { LEGAL_DOCUMENTS } from "../shared/app-info.js";
import type { IpcCalls } from "../shared/contracts.js";
import { asRecord } from "../shared/records.js";
import { exportState, requireBackupPassphrase, stageRestore } from "../service/backups.js";
import type { createBackups } from "../service/backups.js";
import type { createAppLog } from "../service/app-log.js";
import { cleanLogText } from "../service/app-log.js";
import { RELEASES_URL } from "../service/updates.js";
import type { createAppSettings } from "../service/updates.js";

export type Handle = <Channel extends keyof IpcCalls>(
  channel: Channel,
  callback: (request: unknown, window: BrowserWindow) => ReturnType<IpcCalls[Channel]> | Promise<ReturnType<IpcCalls[Channel]>>,
) => void;

const ISSUES_URL = "https://github.com/RyRyGuy2/Honeycomb/issues/new";
const MAX_REPORTED_ERRORS = 50;

/** Backups, data export, updates, logs and help. */
export function registerAppHandlers(options: {
  handle: Handle;
  backups: ReturnType<typeof createBackups>;
  settings: ReturnType<typeof createAppSettings>;
  log: ReturnType<typeof createAppLog>;
  profile: string | undefined;
  account: () => AppInfo["account"];
  /** Refuses while a chat, workflow, setup or background run is active. */
  ensureIdle: (action: string) => Promise<void>;
  /** Writes everything still in memory. */
  flush: () => Promise<unknown>;
  /** Closes the app and starts it again. */
  restart: () => void;
}) {
  const { handle, backups, settings, log } = options;
  const root = () => app.getPath("userData");
  const info = (): AppInfo => ({
    version: app.getVersion(), account: options.account(), ...(options.profile && { profile: options.profile }), updates: settings.status(), welcomed: settings.welcomed(), agreed: settings.agreed(),
  });

  handle("app-info", info);
  handle("check-updates", (manual) => settings.check(manual === true));
  handle("set-update-checks", (automatic) => settings.setAutomatic(automatic));
  handle("open-release-page", () => shell.openExternal(RELEASES_URL));
  handle("dismiss-welcome", () => settings.setWelcomed());
  handle("accept-terms", () => settings.setAgreed());

  handle("backup-status", () => backups.status());
  handle("enable-backups", async (passphrase, window): Promise<BackupStatus | undefined> => {
    requireBackupPassphrase(passphrase);
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: "Choose where to keep backups", buttonLabel: "Keep backups here", properties: ["openDirectory", "createDirectory"],
      defaultPath: backups.status().folder ?? app.getPath("documents"),
    });
    if (canceled || !filePaths[0]) return undefined;
    await options.flush();
    return backups.enable(filePaths[0], passphrase);
  });
  handle("back-up-now", async () => {
    await options.flush();
    return backups.run();
  });
  handle("disable-backups", () => backups.disable());
  handle("restore-backup", async (passphrase, window) => {
    if (typeof passphrase !== "string" || !passphrase) throw new Error("Enter the backup's passphrase.");
    await options.ensureIdle("restoring a backup");
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: "Choose a Honeycomb backup", properties: ["openFile"], filters: [{ name: "Honeycomb backup", extensions: ["hcbackup"] }],
      defaultPath: backups.status().folder ?? app.getPath("documents"),
    });
    if (canceled || !filePaths[0]) return false;
    const { createdAt, files } = await backups.read(filePaths[0], passphrase);
    const { response } = await dialog.showMessageBox(window, {
      type: "warning", title: "Restore backup",
      message: `Replace Honeycomb's data with the backup from ${new Date(createdAt).toLocaleString()}?`,
      detail: "Chats, workflows, settings and background run history saved since then are replaced, and Honeycomb restarts. The current data is kept in the “before-restore” folder inside Honeycomb's data folder until the next restore or factory reset.",
      buttons: ["Cancel", "Restore and restart"], defaultId: 0, cancelId: 0,
    });
    if (response !== 1 || window.isDestroyed()) return false;
    await options.ensureIdle("restoring a backup");
    await stageRestore(root(), files);
    options.restart();
    return true;
  });

  handle("export-data", async (_request, window) => {
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      title: "Export your Honeycomb data", filters: [{ name: "JSON", extensions: ["json"] }],
      defaultPath: join(app.getPath("documents"), `honeycomb-data-${new Date().toISOString().slice(0, 10)}.json`),
    });
    if (canceled || !filePath) return false;
    await options.flush();
    await writeFile(filePath, await exportState(root(), new Date().toISOString()), { mode: 0o600 });
    return true;
  });

  handle("legal-document", (name) => {
    if (typeof name !== "string" || !Object.hasOwn(LEGAL_DOCUMENTS, name)) throw new Error("Choose a document.");
    return readFile(new URL(`../renderer/${name}.md`, import.meta.url), "utf8");
  });
  handle("copy-diagnostics", () => clipboard.writeText([
    `Honeycomb ${app.getVersion()}${options.profile ? ` (${options.profile})` : ""}${app.isPackaged ? "" : ", development build"}`,
    `${process.platform} ${process.getSystemVersion()} ${process.arch}, Electron ${process.versions.electron}`,
    "", "Recent errors:", log.tail() || "None recorded.",
  ].join("\n")));
  handle("open-data-folder", async () => {
    const problem = await shell.openPath(root());
    if (problem) throw new Error("Could not open the data folder.");
  });
  handle("report-problem", () => shell.openExternal(ISSUES_URL));

  let reported = 0;
  handle("report-error", (request) => {
    const { message, stack } = asRecord(request) ?? {};
    // A screen that fails in a loop must not fill the log.
    if (typeof message !== "string" || ++reported > MAX_REPORTED_ERRORS) return;
    log.error("Screen error:", message.slice(0, 1_000), typeof stack === "string" ? stack.slice(0, 4_000) : "");
  });
  handle("reload-window", (_request, window) => window.webContents.reload());
}

/** Records failures that nothing else caught, and tells the user when the window has stopped working. */
export function watchForCrashes(log: ReturnType<typeof createAppLog>) {
  const print = console.error.bind(console);
  console.error = (...parts: unknown[]) => {
    print(...parts);
    log.error(...parts);
  };
  let shown = false;
  process.on("uncaughtException", (error) => {
    console.error("Unexpected error", error);
    if (shown || !app.isReady()) return;
    shown = true;
    dialog.showErrorBox("Honeycomb ran into a problem",
      `${cleanLogText(error.message).slice(0, 500)}\n\nYour saved chats are safe. Restart Honeycomb if something stops working. Settings → Help has details you can copy.`);
  });
  process.on("unhandledRejection", (reason) => console.error("Unexpected error", reason));
  app.on("child-process-gone", (_event, details) => {
    if (details.reason !== "clean-exit" && details.reason !== "killed") console.error("A background part of the app stopped", details.type, details.reason);
  });
}

export function watchWindow(window: BrowserWindow) {
  window.webContents.on("render-process-gone", (_event, { reason, exitCode }) => {
    if (reason === "clean-exit" || window.isDestroyed()) return;
    console.error("The window stopped", reason, exitCode);
    void dialog.showMessageBox(window, {
      type: "error", title: "Honeycomb", message: "The Honeycomb window stopped working.",
      detail: "Running tasks continue. Reload the window to carry on.", buttons: ["Reload", "Close"], defaultId: 0, cancelId: 1,
    }).then(({ response }) => {
      if (window.isDestroyed()) return;
      if (response === 0) window.webContents.reload();
      else window.close();
    });
  });
}
