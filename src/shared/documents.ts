/**
 * Pure helpers for the Documents workspace. These functions do not touch the file system,
 * so the main process and the renderer can share the same naming, overview and diff rules.
 */

export const DOCUMENTS_DIRECTORY = "Documents";
export const OVERVIEW_FILE_NAME = "overview.md";
export const MAX_DOCUMENT_CHARS = 2_000_000;
export const MAX_NAME_LENGTH = 100;

export type DocumentItemKind = "folder" | "document";

export interface OverviewItem {
  name: string;
  kind: DocumentItemKind;
}

export interface ParsedOverview {
  purpose: string;
  descriptions: Record<string, string>;
  links: string[];
  trailing: string;
}

const RESERVED_WINDOWS_NAMES = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const INVALID_NAME_CHARS = /[<>:"/\\|?*\x00-\x1f\x7f]/;

function baseNameForReserved(value: string) {
  const dot = value.indexOf(".");
  return (dot === -1 ? value : value.slice(0, dot)).trim().toUpperCase();
}

/** Returns an error message for an unsafe single path segment, or undefined when it is valid. */
export function segmentNameError(value: unknown): string | undefined {
  if (typeof value !== "string") return "Enter a name.";
  const name = value.trim();
  if (!name) return "Enter a name.";
  if (name === "." || name === "..") return "This name is not allowed.";
  if (name.length > MAX_NAME_LENGTH) return `Use a name of ${MAX_NAME_LENGTH} characters or fewer.`;
  if (INVALID_NAME_CHARS.test(name)) return 'A name cannot contain \\ / : * ? " < > | or control characters.';
  if (/[. ]$/.test(name)) return "A name cannot end with a dot or space.";
  if (RESERVED_WINDOWS_NAMES.test(baseNameForReserved(name))) return `"${name}" is a reserved Windows name.`;
  return undefined;
}

/** Validates and normalizes a Markdown document name. Missing extensions become .md. */
export function normalizeDocumentName(value: unknown): string {
  if (typeof value !== "string") throw new Error("Enter a document name.");
  const trimmed = value.trim();
  if (!trimmed) throw new Error("Enter a document name.");
  const hasMarkdownExtension = /\.md$/i.test(trimmed);
  if (!hasMarkdownExtension && trimmed.includes(".")) {
    // Report an unsafe path segment before the unsupported-extension error.
    const error = segmentNameError(trimmed);
    if (error) throw new Error(error);
    throw new Error("Only .md documents are supported.");
  }
  const stem = hasMarkdownExtension ? trimmed.replace(/\.md$/i, "") : trimmed;
  if (!stem || stem === "." || stem === "..") throw new Error("Enter a document name.");
  const error = segmentNameError(stem);
  if (error) throw new Error(error);
  const normalized = `${trimmed.replace(/\.md$/i, "")}.md`;
  if (normalized.toLowerCase() === OVERVIEW_FILE_NAME) {
    throw new Error("Each folder has its own overview.md. Use Refresh overview or Restore overview instead.");
  }
  return normalized;
}

/** Validates and normalizes a folder name. */
export function normalizeFolderName(value: unknown): string {
  if (typeof value !== "string") throw new Error("Enter a folder name.");
  const trimmed = value.trim();
  const error = segmentNameError(trimmed);
  if (error) throw new Error(error);
  return trimmed;
}

export function documentTitle(fileName: string) {
  return fileName.replace(/\.md$/i, "");
}

/** Key used to match a folder item in an overview listing and in saved descriptions. */
export function overviewItemKey(item: OverviewItem) {
  return item.kind === "folder" ? `${item.name}/` : item.name;
}

export function overviewItemHref(item: OverviewItem) {
  return item.kind === "folder" ? `./${item.name}/` : `./${item.name}`;
}

/** Folder items first, then documents, each sorted by name; the overview itself is omitted. */
export function orderedOverviewItems(items: readonly OverviewItem[]): OverviewItem[] {
  const filtered = items.filter((item) => !(item.kind === "document" && item.name.toLowerCase() === OVERVIEW_FILE_NAME));
  const folders = filtered.filter((item) => item.kind === "folder").sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const documents = filtered.filter((item) => item.kind === "document").sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return [...folders, ...documents];
}

export function defaultOverviewPurpose(folderName: string, isRoot: boolean) {
  return isRoot
    ? "This folder holds the project documents. Read this overview before you open another document or subfolder here."
    : `This folder holds the documents for ${folderName}. Read this overview before you open another document or subfolder here.`;
}

function linkKey(target: string) {
  let value = target.trim();
  if (value.startsWith("./")) value = value.slice(2);
  return value;
}

const LIST_ENTRY = /^\s*[-*]\s+\[([^\]]+)\]\(([^)]+)\)(?:\s*(?:—|–|-|:)\s*(.*))?$/;
const CONTENTS_HEADING = /^##\s+Contents\s*$/i;
const ANY_HEADING = /^#{1,6}\s/;

/** Reads the purpose, descriptions and links from an overview document. */
export function parseOverview(text: string): ParsedOverview {
  const lines = (typeof text === "string" ? text : "").replace(/\r\n?/g, "\n").split("\n");
  const descriptions: Record<string, string> = {};
  const links: string[] = [];
  const contentsIndex = lines.findIndex((line) => CONTENTS_HEADING.test(line.trim()));

  function collectEntry(line: string) {
    const match = LIST_ENTRY.exec(line);
    if (!match) return;
    const key = linkKey(match[2] ?? "");
    if (!key) return;
    links.push(key);
    const description = (match[3] ?? "").trim();
    if (description) descriptions[key] = description;
  }

  if (contentsIndex !== -1) {
    const header = lines.slice(0, contentsIndex);
    const purposeLines = header[0]?.startsWith("# ") ? header.slice(1) : header;
    const after = lines.slice(contentsIndex + 1);
    const nextHeading = after.findIndex((line) => ANY_HEADING.test(line.trim()));
    const listing = nextHeading === -1 ? after : after.slice(0, nextHeading);
    for (const line of listing) collectEntry(line);
    const trailing = nextHeading === -1 ? "" : after.slice(nextHeading).join("\n").trim();
    return { purpose: purposeLines.join("\n").trim(), descriptions, links, trailing };
  }

  // A manually written overview without a Contents heading still keeps its purpose and entries.
  const header = lines[0]?.trim().startsWith("# ") ? lines.slice(1) : lines;
  const purposeLines: string[] = [];
  for (const line of header) {
    if (LIST_ENTRY.test(line)) {
      collectEntry(line);
      continue;
    }
    if (ANY_HEADING.test(line.trim())) break;
    purposeLines.push(line);
  }
  return { purpose: purposeLines.join("\n").trim(), descriptions, links, trailing: "" };
}

export interface GenerateOverviewInput {
  folderName: string;
  isRoot: boolean;
  items: readonly OverviewItem[];
  purpose?: string;
  descriptions?: Record<string, string>;
  trailing?: string;
}

/** Generates an overview with a purpose paragraph and sorted relative links with short descriptions. */
export function generateOverview(input: GenerateOverviewInput): string {
  const items = orderedOverviewItems(input.items);
  const purpose = input.purpose?.trim() || defaultOverviewPurpose(input.folderName, input.isRoot);
  const descriptions = input.descriptions ?? {};
  const lines = [`# ${input.folderName} overview`, "", purpose, "", "## Contents", ""];
  if (!items.length) {
    lines.push("_No documents or subfolders yet._");
  } else {
    for (const item of items) {
      const key = overviewItemKey(item);
      const label = item.kind === "folder" ? `${item.name}/` : item.name;
      const description = descriptions[key]?.trim() || (item.kind === "folder" ? "Folder" : "Markdown document");
      lines.push(`- [${label}](${overviewItemHref(item)}) — ${description}`);
    }
  }
  const trailing = input.trailing?.trim();
  if (trailing) lines.push("", trailing);
  return `${lines.join("\n")}\n`;
}

/** True when the overview links no longer match the folder's immediate documents and subfolders. */
export function overviewStale(text: string, items: readonly OverviewItem[]) {
  const expected = orderedOverviewItems(items).map(overviewItemKey).sort();
  const actual = [...parseOverview(text).links].sort();
  if (expected.length !== actual.length) return true;
  return expected.some((key, index) => key !== actual[index]);
}

/**
 * Builds a readable unified-style diff. A very large change falls back to a whole-file replacement
 * so the preview stays responsive.
 */
export function buildDocumentDiff(base: string, proposed: string, label: string) {
  const normalize = (value: string) => value.replace(/\r\n?/g, "\n");
  const oldText = normalize(base);
  const newText = normalize(proposed);
  const oldLines = oldText ? oldText.split("\n") : [];
  const newLines = newText ? newText.split("\n") : [];
  const header = `--- a/${label}\n+++ b/${label}`;

  interface Op { kind: "same" | "add" | "remove"; line: string }
  let ops: Op[] = [];
  if (oldLines.length * newLines.length > 2_000_000) {
    ops = [
      ...oldLines.map((line): Op => ({ kind: "remove", line })),
      ...newLines.map((line): Op => ({ kind: "add", line })),
    ];
  } else {
    const rows = oldLines.length + 1;
    const cols = newLines.length + 1;
    const table = new Uint32Array(rows * cols);
    for (let i = oldLines.length - 1; i >= 0; i--) {
      for (let j = newLines.length - 1; j >= 0; j--) {
        table[i * cols + j] = oldLines[i] === newLines[j]
          ? (table[(i + 1) * cols + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * cols + j] ?? 0, table[i * cols + j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < oldLines.length && j < newLines.length) {
      if (oldLines[i] === newLines[j]) {
        ops.push({ kind: "same", line: oldLines[i] ?? "" });
        i++;
        j++;
      } else if ((table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + j + 1] ?? 0)) {
        ops.push({ kind: "remove", line: oldLines[i] ?? "" });
        i++;
      } else {
        ops.push({ kind: "add", line: newLines[j] ?? "" });
        j++;
      }
    }
    while (i < oldLines.length) ops.push({ kind: "remove", line: oldLines[i++] ?? "" });
    while (j < newLines.length) ops.push({ kind: "add", line: newLines[j++] ?? "" });
  }

  const firstChange = ops.findIndex((op) => op.kind !== "same");
  if (firstChange === -1) return `${header}\n`;
  const lastChange = ops.length - 1 - [...ops].reverse().findIndex((op) => op.kind !== "same");
  const start = Math.max(0, firstChange - 3);
  const end = Math.min(ops.length, lastChange + 4);
  let oldLine = 1;
  let newLine = 1;
  for (let index = 0; index < start; index++) {
    if (ops[index]?.kind !== "add") oldLine++;
    if (ops[index]?.kind !== "remove") newLine++;
  }
  const slice = ops.slice(start, end);
  const oldCount = slice.filter((op) => op.kind !== "add").length;
  const newCount = slice.filter((op) => op.kind !== "remove").length;
  const body = slice.map((op) => `${op.kind === "same" ? " " : op.kind === "add" ? "+" : "-"}${op.line}`);
  return `${header}\n@@ -${oldLine},${oldCount} +${newLine},${newCount} @@\n${body.join("\n")}\n`;
}

/**
 * Extracts the proposed Markdown from a provider reply. A fenced markdown block is preferred;
 * a reply without a fence is treated as the complete replacement document.
 */
export function extractProposedMarkdown(reply: string) {
  const text = (typeof reply === "string" ? reply : "").replace(/\r\n?/g, "\n");
  const fenced = /```(?:markdown|md)?[ \t]*\n([\s\S]*?)```/i.exec(text);
  const value = fenced ? (fenced[1] ?? "") : text.trim();
  if (!value.trim()) return "";
  return value.endsWith("\n") ? value : `${value}\n`;
}

/** Returns the folder path that contains a document, using the path's own separator style. */
export function parentFolderPath(path: string) {
  const backslash = path.lastIndexOf("\\");
  const slash = path.lastIndexOf("/");
  const index = Math.max(backslash, slash);
  return index > 0 ? path.slice(0, index) : path;
}
