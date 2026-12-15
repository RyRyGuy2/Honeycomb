import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  FREEBUFF_MCP_CONFIG_FILE, FREEBUFF_MCP_CONFIG_LIMIT, FREEBUFF_MCP_IMPORTED_OFF_FILE,
  FREEBUFF_MCP_IMPORTED_OFF_LIMIT, clearFreebuffImportedOff, formatFreebuffMcpConfig,
  freebuffImportedOff, inspectFreebuffMcpConfig, mergeFreebuffMcpConfig,
  type FreebuffMcpSetupStatus, type McpLaunchSpec,
} from "../shared/mcp-setup.js";

/**
 * Freebuff reads MCP servers from the shared home config. This service owns only that config and
 * the import-off switch; it never starts Freebuff or changes its approvals.
 */

export interface FreebuffMcpCliDetection {
  found: boolean;
  detail?: string;
}

export interface FreebuffMcpSetupOptions {
  home: () => string;
  launch: () => McpLaunchSpec;
  detectCli: () => Promise<FreebuffMcpCliDetection>;
}

async function readCappedText(path: string, maxBytes: number): Promise<string | undefined> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!info.isFile()) throw new Error(`${path} is not a file.`);
  if (info.size > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes.`);
  try {
    const text = await readFile(path, "utf8");
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes.`);
    return text;
  } catch (error) {
    if (error instanceof Error && /is larger than/.test(error.message)) throw error;
    throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Writes through a private temporary file and checks that the original did not change before the
 * rename, so a simultaneous edit by Freebuff or the owner is never overwritten.
 */
async function updateCappedFile(
  path: string,
  maxBytes: number,
  update: (existing: string | undefined) => { text: string | undefined; changed: boolean },
): Promise<void> {
  let original: string | undefined;
  try {
    original = await readCappedText(path, maxBytes);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} Fix ${path} before setup can update it.`);
  }
  let next: { text: string | undefined; changed: boolean };
  try {
    next = update(original);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} (${path})`);
  }
  if (!next.changed || next.text === undefined) return;
  if (Buffer.byteLength(next.text, "utf8") > maxBytes) {
    throw new Error(`The updated ${path} would be larger than ${maxBytes} bytes. Honeycomb left it unchanged.`);
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, next.text, { mode: 0o600, flag: "wx" });
    const current = await readCappedText(path, maxBytes);
    if (current !== original) {
      throw new Error(`${path} changed while Honeycomb was updating it. Nothing was overwritten. Try Set up Freebuff again.`);
    }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export function createFreebuffMcpSetup(options: FreebuffMcpSetupOptions) {
  const paths = () => {
    const directory = join(options.home(), ".agents");
    return {
      config: join(directory, FREEBUFF_MCP_CONFIG_FILE),
      importedOff: join(directory, FREEBUFF_MCP_IMPORTED_OFF_FILE),
    };
  };

  /** Freebuff ignores a missing or unreadable off list, so status does the same. */
  async function readImportedOff(): Promise<string | undefined> {
    try {
      return await readCappedText(paths().importedOff, FREEBUFF_MCP_IMPORTED_OFF_LIMIT);
    } catch {
      return undefined;
    }
  }

  async function status(): Promise<FreebuffMcpSetupStatus> {
    const launch = options.launch();
    const current = paths();
    let detection: FreebuffMcpCliDetection;
    try {
      detection = await options.detectCli();
    } catch (error) {
      detection = { found: false, detail: error instanceof Error ? error.message : String(error) };
    }
    let detail = detection.detail;
    let configured = false;
    try {
      const text = await readCappedText(current.config, FREEBUFF_MCP_CONFIG_LIMIT);
      const inspected = inspectFreebuffMcpConfig(text, launch);
      if (inspected.invalid) {
        detail = `${inspected.invalid} Fix ${current.config} before setup can update it.`;
      } else if (inspected.configured) {
        if (freebuffImportedOff(await readImportedOff())) {
          detail = "Freebuff lists honeycomb as an imported server that is off. Choose Set up Freebuff to turn it on.";
        } else {
          configured = true;
        }
      }
    } catch (error) {
      detail = `${error instanceof Error ? error.message : String(error)} Fix ${current.config} before setup can update it.`;
    }
    return { found: detection.found, configured, configPath: current.config, ...(detail ? { detail } : {}) };
  }

  async function setup(): Promise<void> {
    const launch = options.launch();
    const current = paths();
    await updateCappedFile(current.config, FREEBUFF_MCP_CONFIG_LIMIT, (text) => mergeFreebuffMcpConfig(text, launch));
    const off = await readImportedOff();
    if (freebuffImportedOff(off)) {
      await updateCappedFile(current.importedOff, FREEBUFF_MCP_IMPORTED_OFF_LIMIT, (text) => clearFreebuffImportedOff(text));
    }
    const result = await status();
    if (!result.configured) throw new Error(result.detail || "Freebuff did not keep the Honeycomb MCP entry.");
  }

  return {
    status,
    setup,
    copyText: () => formatFreebuffMcpConfig(options.launch()),
  };
}
