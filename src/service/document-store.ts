import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { DocumentContent, DocumentFile, DocumentFolder, DocumentNode, SearchResult } from "../shared/contracts.js";
import {
  DOCUMENTS_DIRECTORY, MAX_DOCUMENT_CHARS, OVERVIEW_FILE_NAME, documentTitle, generateOverview,
  normalizeDocumentName, normalizeFolderName, orderedOverviewItems, overviewStale as staleListing,
  parseOverview,
} from "../shared/documents.js";
import type { DocumentItemKind, OverviewItem } from "../shared/documents.js";

const MAX_SEARCH_QUERY = 200;
const MAX_SEARCH_RESULTS = 100;
const MAX_SEARCH_SNIPPET = 200;

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function snippetFor(text: string, index: number) {
  const source = text.replace(/\s+/g, " ");
  const normalizedIndex = text.slice(0, index).replace(/\s+/g, " ").length;
  const start = Math.max(0, normalizedIndex - 60);
  const piece = source.slice(start, start + MAX_SEARCH_SNIPPET).trim();
  return `${start > 0 ? "…" : ""}${piece}${start + MAX_SEARCH_SNIPPET < source.length ? "…" : ""}`;
}

export type DocumentStore = ReturnType<typeof createDocumentStore>;

/** Project-local Markdown documents under `<project>/Documents`. */
export function createDocumentStore(projectPath: string) {
  if (typeof projectPath !== "string" || !projectPath.trim()) {
    throw new Error("Choose a project before opening documents.");
  }
  const projectRoot = resolve(projectPath);
  const root = join(projectRoot, DOCUMENTS_DIRECTORY);

  function contained(target: unknown, allowRoot: boolean) {
    if (typeof target !== "string" || !target || target.includes("\0") || target.length > 4096) {
      throw new Error("Invalid document path.");
    }
    const resolved = resolve(target);
    const rel = relative(root, resolved);
    if (rel === "") {
      if (!allowRoot) throw new Error("This action is not available for the documents root.");
      return resolved;
    }
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("This path is outside the project's Documents folder.");
    }
    return resolved;
  }

  async function exists(target: string) {
    try {
      await stat(target);
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  async function requireFolder(folderPath: unknown) {
    const folder = contained(folderPath, true);
    let info;
    try {
      info = await stat(folder);
    } catch (error) {
      if (isMissing(error)) throw new Error("This folder no longer exists.");
      throw error;
    }
    if (!info.isDirectory()) throw new Error("This path is not a folder.");
    return folder;
  }

  async function writeAtomic(path: string, value: string) {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    try {
      await writeFile(temporary, value, "utf8");
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async function diskItems(folder: string): Promise<OverviewItem[]> {
    const entries = await readdir(folder, { withFileTypes: true });
    const items: OverviewItem[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) items.push({ name: entry.name, kind: "folder" });
      else if (entry.isFile() && /\.md$/i.test(entry.name) && entry.name.toLowerCase() !== OVERVIEW_FILE_NAME) {
        items.push({ name: entry.name, kind: "document" });
      }
    }
    return orderedOverviewItems(items);
  }

  async function contentFor(path: string, info?: { mtimeMs: number }): Promise<DocumentContent> {
    const file = await readFile(path, "utf8");
    const stats = info ?? await stat(path);
    return { path, value: file, mtimeMs: stats.mtimeMs, dirty: false };
  }

  async function ensureRoot() {
    let missing = false;
    try {
      const info = await stat(root);
      if (!info.isDirectory()) throw new Error("The project's Documents path is not a folder.");
    } catch (error) {
      if (isMissing(error)) missing = true;
      else throw error;
    }
    if (missing) {
      await mkdir(root, { recursive: true });
      await ensureOverview(root);
    }
  }

  async function ensureOverview(folderPath: unknown) {
    const folder = await requireFolder(folderPath);
    const overview = join(folder, OVERVIEW_FILE_NAME);
    if (!await exists(overview)) {
      const items = await diskItems(folder);
      const name = folder === root ? DOCUMENTS_DIRECTORY : basename(folder);
      await writeAtomic(overview, generateOverview({ folderName: name, isRoot: folder === root, items }));
    }
    return readOverview(folder);
  }

  async function readOverview(folderPath: unknown): Promise<DocumentContent> {
    const folder = await requireFolder(folderPath);
    const overview = join(folder, OVERVIEW_FILE_NAME);
    try {
      const info = await stat(overview);
      if (!info.isFile()) throw new Error("overview.md is not a file.");
      return contentFor(overview, info);
    } catch (error) {
      if (isMissing(error)) throw new Error("This folder has no overview.md. Restore the overview to create one.");
      throw error;
    }
  }

  async function refreshOverview(folderPath: unknown, renames?: Record<string, string>): Promise<DocumentContent> {
    const folder = await requireFolder(folderPath);
    const overview = join(folder, OVERVIEW_FILE_NAME);
    let existing = "";
    try {
      existing = await readFile(overview, "utf8");
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const parsed = existing ? parseOverview(existing) : { purpose: "", descriptions: {}, links: [], trailing: "" };
    const descriptions = { ...parsed.descriptions };
    if (renames) {
      for (const [oldKey, newKey] of Object.entries(renames)) {
        if (descriptions[oldKey] !== undefined) {
          descriptions[newKey] = descriptions[oldKey]!;
          delete descriptions[oldKey];
        }
      }
    }
    const items = await diskItems(folder);
    const name = folder === root ? DOCUMENTS_DIRECTORY : basename(folder);
    const generated = generateOverview({
      folderName: name, isRoot: folder === root, items,
      purpose: parsed.purpose, descriptions, trailing: parsed.trailing,
    });
    await writeAtomic(overview, generated);
    return readOverview(folder);
  }

  async function overviewStale(folderPath: unknown) {
    const folder = await requireFolder(folderPath);
    const overview = join(folder, OVERVIEW_FILE_NAME);
    let text: string;
    try {
      text = await readFile(overview, "utf8");
    } catch (error) {
      if (isMissing(error)) return true;
      throw error;
    }
    return staleListing(text, await diskItems(folder));
  }

  async function fileNode(path: string, name = basename(path)): Promise<DocumentFile> {
    const info = await stat(path);
    return { type: "document", name, path, size: info.size, mtimeMs: info.mtimeMs };
  }

  async function nodeFor(path: string, kind: DocumentItemKind): Promise<DocumentNode> {
    return kind === "folder" ? folderNode(path) : fileNode(path);
  }

  async function folderNode(folder: string): Promise<DocumentFolder> {
    const entries = await readdir(folder, { withFileTypes: true });
    const folders: DocumentFolder[] = [];
    const documents: DocumentFile[] = [];
    const overviewItems: OverviewItem[] = [];
    for (const entry of entries) {
      const child = join(folder, entry.name);
      if (entry.isDirectory()) {
        folders.push(await folderNode(child));
        overviewItems.push({ name: entry.name, kind: "folder" });
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        documents.push(await fileNode(child, entry.name));
        if (entry.name.toLowerCase() !== OVERVIEW_FILE_NAME) overviewItems.push({ name: entry.name, kind: "document" });
      }
    }
    folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    documents.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    const overviewPath = join(folder, OVERVIEW_FILE_NAME);
    let overviewMissing = true;
    let stale = false;
    try {
      const info = await stat(overviewPath);
      if (info.isFile()) {
        overviewMissing = false;
        stale = staleListing(await readFile(overviewPath, "utf8"), overviewItems);
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return {
      type: "folder",
      name: folder === root ? DOCUMENTS_DIRECTORY : basename(folder),
      path: folder,
      children: [...folders, ...documents],
      overviewMissing,
      overviewStale: stale,
    };
  }

  async function listTree(): Promise<DocumentNode[]> {
    await ensureRoot();
    return [await folderNode(root)];
  }

  function documentPath(path: unknown) {
    const item = contained(path, false);
    if (!/\.md$/i.test(basename(item))) throw new Error("Only .md documents are supported.");
    return item;
  }

  async function read(path: unknown): Promise<DocumentContent> {
    const item = documentPath(path);
    let info;
    try {
      info = await stat(item);
    } catch (error) {
      if (isMissing(error)) throw new Error("This document no longer exists.");
      throw error;
    }
    if (!info.isFile()) throw new Error("This path is not a document.");
    return contentFor(item, info);
  }

  async function write(path: unknown, value: unknown, expectMtimeMs?: number): Promise<DocumentContent> {
    const item = documentPath(path);
    if (typeof value !== "string") throw new Error("Enter the document text.");
    if (value.length > MAX_DOCUMENT_CHARS) throw new Error("This document is too large to save.");
    let info;
    try {
      info = await stat(item);
    } catch (error) {
      if (isMissing(error)) throw new Error("This document no longer exists. Reload the folder.");
      throw error;
    }
    if (!info.isFile()) throw new Error("This path is not a document.");
    if (expectMtimeMs !== undefined) {
      if (typeof expectMtimeMs !== "number" || !Number.isFinite(expectMtimeMs)) throw new Error("Invalid document version.");
      if (Math.abs(info.mtimeMs - expectMtimeMs) > 1e-6) {
        throw new Error("This document changed on disk since it was opened. Reload it or keep your version.");
      }
    }
    await writeAtomic(item, value);
    const updated = await stat(item);
    return { path: item, value, mtimeMs: updated.mtimeMs, dirty: false };
  }

  async function createFolder(parentPath: unknown, name: unknown): Promise<DocumentFolder> {
    await ensureRoot();
    const parent = await requireFolder(parentPath);
    const folderName = normalizeFolderName(name);
    const target = contained(join(parent, folderName), false);
    if (await exists(target)) throw new Error(`"${folderName}" already exists in this folder.`);
    await mkdir(target);
    await ensureOverview(target);
    await refreshOverview(parent);
    return folderNode(target);
  }

  async function createDocument(parentPath: unknown, name: unknown): Promise<DocumentFile> {
    await ensureRoot();
    const parent = await requireFolder(parentPath);
    const fileName = normalizeDocumentName(name);
    const target = contained(join(parent, fileName), false);
    if (await exists(target)) throw new Error(`"${fileName}" already exists in this folder.`);
    await writeAtomic(target, `# ${documentTitle(fileName)}\n`);
    await refreshOverview(parent);
    return fileNode(target, fileName);
  }

  function itemKind(info: { isDirectory(): boolean }) {
    return info.isDirectory() ? "folder" : "document";
  }

  async function renameItem(path: unknown, newName: unknown): Promise<DocumentNode> {
    await ensureRoot();
    const item = contained(path, false);
    let info;
    try {
      info = await stat(item);
    } catch (error) {
      if (isMissing(error)) throw new Error("This item no longer exists.");
      throw error;
    }
    const kind = itemKind(info);
    const validName = kind === "folder" ? normalizeFolderName(newName) : normalizeDocumentName(newName);
    const parent = dirname(item);
    const target = contained(join(parent, validName), false);
    const oldName = basename(item);
    if (target === item) return nodeFor(item, kind);
    if (target.toLowerCase() !== item.toLowerCase() && await exists(target)) {
      throw new Error(`"${validName}" already exists in this folder.`);
    }
    await rename(item, target);
    const oldKey = kind === "folder" ? `${oldName}/` : oldName;
    const newKey = kind === "folder" ? `${validName}/` : validName;
    await refreshOverview(parent, { [oldKey]: newKey });
    return nodeFor(target, kind);
  }

  async function moveItem(path: unknown, targetParentPath: unknown): Promise<DocumentNode> {
    const item = contained(path, false);
    let info;
    try {
      info = await stat(item);
    } catch (error) {
      if (isMissing(error)) throw new Error("This item no longer exists.");
      throw error;
    }
    const kind = itemKind(info);
    const targetParent = await requireFolder(targetParentPath);
    if (info.isDirectory()) {
      const rel = relative(item, targetParent);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
        throw new Error("A folder cannot be moved into itself or one of its subfolders.");
      }
    }
    const parent = dirname(item);
    if (targetParent === parent) return nodeFor(item, kind);
    const name = basename(item);
    const target = contained(join(targetParent, name), false);
    if (await exists(target)) throw new Error(`"${name}" already exists in the target folder.`);
    await rename(item, target);
    await refreshOverview(parent);
    await refreshOverview(targetParent);
    return nodeFor(target, kind);
  }

  async function deleteItem(path: unknown): Promise<void> {
    const item = contained(path, false);
    let info;
    try {
      info = await stat(item);
    } catch (error) {
      if (isMissing(error)) throw new Error("This item no longer exists.");
      throw error;
    }
    const parent = dirname(item);
    const removingOverview = info.isFile() && basename(item).toLowerCase() === OVERVIEW_FILE_NAME;
    await rm(item, { recursive: info.isDirectory(), force: false });
    // Deleting the overview leaves it missing on purpose so the user can choose Restore overview.
    if (!removingOverview) await refreshOverview(parent);
  }

  async function search(query: unknown): Promise<SearchResult[]> {
    if (typeof query !== "string") throw new Error("Enter search text.");
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    if (needle.length > MAX_SEARCH_QUERY) throw new Error(`Keep the search to ${MAX_SEARCH_QUERY} characters or fewer.`);
    if (!await exists(root)) return [];
    const results: SearchResult[] = [];
    async function walk(folder: string) {
      if (results.length >= MAX_SEARCH_RESULTS) return;
      let entries;
      try {
        entries = await readdir(folder, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
      for (const entry of entries) {
        if (results.length >= MAX_SEARCH_RESULTS) return;
        const child = join(folder, entry.name);
        if (entry.isDirectory()) {
          await walk(child);
        } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          const nameMatch = entry.name.toLowerCase().includes(needle);
          let contentMatch = -1;
          let text = "";
          try {
            const info = await stat(child);
            if (info.size <= MAX_DOCUMENT_CHARS * 4) {
              text = await readFile(child, "utf8");
              // Ignore the generated link listing in overview files so a document name
              // search does not also return every folder overview that links it.
              const searchable = entry.name.toLowerCase() === OVERVIEW_FILE_NAME
                ? text.replace(/^\s*[-*]\s+\[[^\]]+\]\([^)]+\)[^\n]*$/gm, "")
                : text;
              contentMatch = searchable.toLowerCase().indexOf(needle);
            }
          } catch {
            continue;
          }
          if (!nameMatch && contentMatch === -1) continue;
          let snippet = "";
          if (contentMatch !== -1) snippet = snippetFor(text, contentMatch);
          else snippet = text.replace(/\s+/g, " ").trim().slice(0, 120);
          results.push({ path: child, name: entry.name, snippet });
        }
      }
    }
    await walk(root);
    results.sort((a, b) => Number(b.name.toLowerCase().includes(needle)) - Number(a.name.toLowerCase().includes(needle)) || a.path.localeCompare(b.path));
    return results;
  }

  return {
    rootPath: root,
    listTree, readOverview, refreshOverview, ensureOverview, overviewStale,
    read, write, createFolder, createDocument, rename: renameItem, move: moveItem, delete: deleteItem, search,
  };
}
