import { lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LOCAL_FILES, STATE_DIRECTORIES, STATE_FILES } from "./app-data.js";
import { BEFORE_RESTORE } from "./backups.js";

const RESET_MARKER = "factory-reset.pending";
export async function requestFactoryReset(userData: string) {
  await mkdir(userData, { recursive: true });
  await writeFile(join(userData, RESET_MARKER), "", { flag: "wx", mode: 0o600 });
}

/** Apply the reset before opening any saved state or starting a connector. Returns whether there was one. */
export async function applyFactoryReset(userData: string, clearBrowserData: () => Promise<void>) {
  try {
    await lstat(join(userData, RESET_MARKER));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const root = await realpath(userData);

  await clearBrowserData();
  for (const name of [...STATE_FILES, ...LOCAL_FILES]) {
    for (const file of [name, `${name}.tmp`]) await rm(join(root, file), { force: true });
  }
  // A damaged history file is set aside under a dated name.
  const damaged = (await readdir(root)).filter((name) => name.startsWith("workspace.damaged-"));
  // Worktrees can hold edits that exist nowhere else, so they stay, as the confirmation says.
  const runtime = (await readdir(join(root, "runtime")).catch(() => [])).filter((name) => name !== "worktrees").map((name) => join("runtime", name));
  for (const name of [...STATE_DIRECTORIES, ...damaged, ...runtime, "connectors", BEFORE_RESTORE, "restore.pending", "restore.pending.tmp", "restore.saved"]) {
    const path = join(root, name);
    const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    // Node unlinks a symbolic link or junction without traversing its target.
    if (entry?.isDirectory()) await rm(path, { recursive: true });
    else if (entry) await rm(path);
  }
  await rm(join(root, RESET_MARKER));
  return true;
}
