import type {
  ChatProfile, DocumentChatTurn, DocumentContent, DocumentFolder, DocumentNode, ProposedDocumentChange, SearchResult,
} from "../../shared/contracts.js";
import { parentFolderPath } from "../../shared/documents.js";
import { messageOf } from "../dom.js";
import { createSignal } from "../signal.js";

const api = window.honeycomb;

export interface OpenDocument {
  path: string;
  value: string;
  savedValue: string;
  mtimeMs: number;
  saving: boolean;
  external?: DocumentContent;
  missing?: boolean;
}

export interface FolderEntry {
  folder: DocumentFolder;
  depth: number;
}

export function fileName(path: string) {
  const parts = path.split(/[\\/]/);
  return parts.at(-1) ?? path;
}

function joinPath(folder: string, name: string) {
  const separator = folder.includes("\\") ? "\\" : "/";
  return `${folder.replace(/[\\/]+$/, "")}${separator}${name}`;
}

function isSamePath(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase();
}

function isInside(path: string, parent: string) {
  if (isSamePath(path, parent)) return true;
  const separator = parent.includes("\\") ? "\\" : "/";
  return path.toLowerCase().startsWith(`${parent.replace(/[\\/]+$/, "").toLowerCase()}${separator}`);
}

function collectFolders(nodes: readonly DocumentNode[], depth = 0, entries: FolderEntry[] = []) {
  for (const node of nodes) {
    if (node.type !== "folder") continue;
    entries.push({ folder: node, depth });
    collectFolders(node.children, depth + 1, entries);
  }
  return entries;
}

function findNode(nodes: readonly DocumentNode[], path: string): DocumentNode | undefined {
  for (const node of nodes) {
    if (isSamePath(node.path, path)) return node;
    if (node.type === "folder") {
      const found = findNode(node.children, path);
      if (found) return found;
    }
  }
  return undefined;
}

let loadedProject: string | undefined;
let tree: DocumentNode[] = [];
let flatFolders: FolderEntry[] = [];
let selectedNode: DocumentNode | undefined;
let activeFolder: DocumentFolder | undefined;
let openDoc: OpenDocument | undefined;
let previewOn = false;
/** Unsaved drafts kept in memory when the owner switches to another project, so no edit is lost. */
const drafts = new Map<string, { projectPath: string; value: string; savedValue: string; mtimeMs: number }>();
let collapsedFolders = new Set<string>();
let localWritePath: string | undefined;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let searchSequence = 0;

let profiles: ChatProfile[] = [];
let selectedProvider = "";
let chatTurns: DocumentChatTurn[] = [];
let pendingChanges: ProposedDocumentChange[] = [];
let chatBusy = false;

let projectPathOf: () => string | undefined = () => undefined;
const signal = createSignal();
const { changed } = signal;

/** The open name or move prompt. Its promise settles when the owner confirms or cancels. */
let namePrompt: { title: string; label: string; confirm: string; initial: string; resolve(value?: string): void } | undefined;
let movePrompt: { title: string; folders: readonly FolderEntry[]; target: string; resolve(value?: string): void } | undefined;
let treeStatus = "";
let chatStatus = "";
let editorNotice = "";
let searchResults: { hits: SearchResult[]; error?: string } | undefined;

function project() {
  return projectPathOf();
}

function isDirty() {
  return Boolean(openDoc && openDoc.value !== openDoc.savedValue);
}

function clearNotice() {
  editorNotice = "";
  changed();
}

// ----- Name and move dialogs -------------------------------------------------

function askName(title: string, label: string, confirm: string, initial: string) {
  return new Promise<string | undefined>((resolve) => {
    namePrompt = { title, label, confirm, initial, resolve };
    changed();
  });
}

export function finishName(value?: string) {
  const prompt = namePrompt;
  namePrompt = undefined;
  changed();
  prompt?.resolve(value);
}

function askMove(title: string, folders: readonly FolderEntry[], target: string) {
  return new Promise<string | undefined>((resolve) => {
    movePrompt = { title, folders, target, resolve };
    changed();
  });
}

export function finishMove(value?: string) {
  const prompt = movePrompt;
  movePrompt = undefined;
  changed();
  prompt?.resolve(value);
}

// ----- Tree ------------------------------------------------------------------

export function toggleFolder(path: string) {
  treeStatus = "";
  if (!collapsedFolders.delete(path)) collapsedFolders.add(path);
  changed();
}

export function folderForPath(path: string) {
  const parent = parentFolderPath(path);
  return flatFolders.find((entry) => isSamePath(entry.folder.path, parent))?.folder;
}

function rootFolder() {
  const root = tree[0];
  return root?.type === "folder" ? root : undefined;
}

async function refreshTree() {
  const projectPath = project();
  if (!projectPath) {
    tree = [];
    flatFolders = [];
    selectedNode = undefined;
    activeFolder = undefined;
    changed();
    return;
  }
  try {
    tree = await api.listDocumentTree(projectPath);
    flatFolders = collectFolders(tree);
    if (selectedNode) {
      selectedNode = findNode(tree, selectedNode.path);
    }
    if (!selectedNode) {
      selectedNode = rootFolder();
      activeFolder = rootFolder();
    } else if (selectedNode.type === "folder") {
      activeFolder = selectedNode;
    }
    treeStatus = "";
    clearNotice();
  } catch (error) {
    treeStatus = messageOf(error, "Could not load documents.");
    changed();
  }
}

// ----- Editor ----------------------------------------------------------------

function openDocumentFromContent(content: DocumentContent, keepSelection = false) {
  const projectPath = project();
  const draftKey = content.path.toLowerCase();
  const draft = drafts.get(draftKey);
  const useDraft = Boolean(draft && projectPath && isSamePath(draft.projectPath, projectPath));
  if (draft) drafts.delete(draftKey);
  openDoc = {
    path: content.path,
    value: useDraft ? draft!.value : content.value,
    savedValue: content.value,
    mtimeMs: content.mtimeMs,
    saving: false,
  };
  previewOn = false;
  clearNotice();
  const folder = folderForPath(content.path);
  if (folder) activeFolder = folder;
  if (!keepSelection) {
    const node = findNode(tree, content.path);
    if (node) selectedNode = node;
  } else if (folder) {
    const folderNode = findNode(tree, folder.path);
    if (folderNode) selectedNode = folderNode;
  }
  changed();
  void loadChatForDocument();
}

export async function refreshOverviewFor(folder: DocumentFolder, openAfter: boolean) {
  const projectPath = project();
  if (!projectPath) return;
  const overviewPath = joinPath(folder.path, "overview.md");
  if (openDoc && isSamePath(openDoc.path, overviewPath) && isDirty()) {
    if (!window.confirm("Refreshing the overview replaces your unsaved edits to overview.md. Continue?")) return;
  }
  localWritePath = overviewPath;
  try {
    const content = await api.refreshDocumentOverview({ projectPath, folderPath: folder.path });
    await refreshTree();
    if (openAfter || (openDoc && isSamePath(openDoc.path, content.path))) {
      openDocumentFromContent(content);
    }
  } catch (error) {
    editorNotice = messageOf(error, "Could not refresh the overview.");
      changed();
  } finally {
    if (localWritePath && isSamePath(localWritePath, overviewPath)) localWritePath = undefined;
  }
}

async function checkExternal() {
  const doc = openDoc;
  const projectPath = project();
  if (!doc || !projectPath || doc.saving) return;
  try {
    const disk = await api.readDocument({ projectPath, path: doc.path });
    if (openDoc !== doc) return;
    doc.missing = false;
    if (disk.value === doc.value && disk.value === doc.savedValue) {
      doc.mtimeMs = disk.mtimeMs;
      doc.external = undefined;
      clearNotice();
    } else if (disk.value === doc.savedValue) {
      // Only the timestamp moved; keep local edits and use the fresh version for the next save.
      doc.mtimeMs = disk.mtimeMs;
      doc.external = undefined;
      clearNotice();
    } else if (disk.value === doc.value) {
      doc.savedValue = disk.value;
      doc.mtimeMs = disk.mtimeMs;
      doc.external = undefined;
      clearNotice();
    } else {
      doc.external = disk;
      clearNotice();
    }
  } catch (error) {
    if (openDoc !== doc) return;
    const message = messageOf(error, "");
    if (/no longer exists|not a document/i.test(message)) {
      doc.missing = true;
      doc.external = undefined;
      clearNotice();
    }
  }
}

export async function overwriteExternal(external: DocumentContent) {
  const doc = openDoc;
  const projectPath = project();
  if (!doc || !projectPath) return;
  doc.saving = true;
  localWritePath = doc.path;
  changed();
  try {
    const content = await api.writeDocument({ projectPath, path: doc.path, value: doc.value, expectMtimeMs: external.mtimeMs });
    if (openDoc === doc) {
      doc.mtimeMs = content.mtimeMs;
      doc.savedValue = content.value;
      doc.saving = false;
      doc.external = undefined;
      doc.missing = false;
    }
    await refreshTree();
    changed();
  } catch (error) {
    if (openDoc === doc) doc.saving = false;
    await checkExternal();
    changed();
    if (openDoc === doc && !doc.external) {
      editorNotice = messageOf(error, "Could not save the document.");
      changed();
    }
  } finally {
    if (localWritePath && isSamePath(localWritePath, doc.path)) localWritePath = undefined;
  }
}

export async function saveDocument() {
  const doc = openDoc;
  const projectPath = project();
  if (!doc || !projectPath || doc.saving || doc.value === doc.savedValue) return;
  doc.saving = true;
  localWritePath = doc.path;
  changed();
  try {
    const content = await api.writeDocument({ projectPath, path: doc.path, value: doc.value, expectMtimeMs: doc.mtimeMs });
    if (openDoc === doc) {
      doc.mtimeMs = content.mtimeMs;
      doc.savedValue = content.value;
      doc.saving = false;
      doc.external = undefined;
      doc.missing = false;
    }
    await refreshTree();
    changed();
  } catch (error) {
    if (openDoc === doc) doc.saving = false;
    await checkExternal();
    changed();
    if (openDoc === doc && !doc.external && !doc.missing) {
      editorNotice = messageOf(error, "Could not save the document.");
      changed();
    }
  } finally {
    if (localWritePath && isSamePath(localWritePath, doc.path)) localWritePath = undefined;
  }
}

export function editDocument(value: string) {
  if (!openDoc) return;
  openDoc.value = value;
  changed();
}

export function togglePreview() {
  previewOn = !previewOn;
  changed();
}

// ----- Open, create, rename, move, delete -----------------------------------

export async function openDocument(path: string, confirmed = false, keepSelection = false) {
  const projectPath = project();
  if (!projectPath) return;
  if (openDoc && isSamePath(openDoc.path, path)) {
    clearNotice();
    return;
  }
  if (!confirmed && openDoc && isDirty()) {
    if (!window.confirm(`Discard unsaved changes to ${fileName(openDoc.path)}?`)) return;
  }
  try {
    const content = await api.readDocument({ projectPath, path });
    openDocumentFromContent(content, keepSelection);
  } catch (error) {
    editorNotice = messageOf(error, "Could not open the document.");
      changed();
  }
}

export async function openFolder(folder: DocumentFolder) {
  if (!project()) return;
  if (openDoc && isDirty() && !isSamePath(openDoc.path, joinPath(folder.path, "overview.md"))) {
    if (!window.confirm(`Discard unsaved changes to ${fileName(openDoc.path)}?`)) return;
  }
  selectedNode = folder;
  activeFolder = folder;
  changed();
  if (folder.overviewMissing) {
    openDoc = undefined;
    chatTurns = [];
    pendingChanges = [];
    clearNotice();
    changed();
    return;
  }
  await openDocument(joinPath(folder.path, "overview.md"), true, true);
}

function targetFolder() {
  if (selectedNode?.type === "folder") return selectedNode;
  if (openDoc) {
    const folder = folderForPath(openDoc.path);
    if (folder) return folder;
  }
  return rootFolder();
}

export async function newFolder() {
  const projectPath = project();
  const parent = targetFolder();
  if (!projectPath || !parent) return;
  const name = await askName("New folder", "Folder name", "Create folder", "");
  if (!name) return;
  try {
    const created = await api.createDocumentFolder({ projectPath, parentPath: parent.path, name });
    await refreshTree();
    const node = findNode(tree, created.path);
    if (node?.type === "folder") await openFolder(node);
  } catch (error) {
    treeStatus = messageOf(error, "Could not create the folder.");
    changed();
  }
}

export async function newDocument() {
  const projectPath = project();
  const parent = targetFolder();
  if (!projectPath || !parent) return;
  const name = await askName("New document", "Document name (Markdown will be added)", "Create document", "");
  if (!name) return;
  try {
    const created = await api.createDocumentFile({ projectPath, parentPath: parent.path, name });
    await refreshTree();
    const node = findNode(tree, created.path);
    if (node) selectedNode = node;
    changed();
    if (!isDirty()) await openDocument(created.path, true);
    else clearNotice();
  } catch (error) {
    treeStatus = messageOf(error, "Could not create the document.");
    changed();
  }
}

export async function renameItem() {
  const projectPath = project();
  const node = selectedNode;
  if (!projectPath || !node) return;
  const name = await askName(`Rename ${node.type === "folder" ? "folder" : "document"}`, "New name", "Rename", node.name);
  if (!name || name === node.name) return;
  const oldPath = node.path;
  try {
    const renamed = await api.renameDocument({ projectPath, path: node.path, newName: name });
    if (openDoc && isInside(openDoc.path, oldPath)) {
      const suffix = openDoc.path.slice(oldPath.length);
      openDoc.path = `${renamed.path}${suffix}`;
    }
    await refreshTree();
    selectedNode = findNode(tree, renamed.path) ?? selectedNode;
    if (openDoc) {
      changed();
      void loadChatForDocument();
    }
    clearNotice();
  } catch (error) {
    treeStatus = messageOf(error, "Could not rename the item.");
    changed();
  }
}

export async function moveItem() {
  const projectPath = project();
  const node = selectedNode;
  if (!projectPath || !node) return;
  const candidates = flatFolders.filter((entry) => {
    if (entry.folder.type !== "folder") return false;
    if (node.type === "folder" && isInside(entry.folder.path, node.path)) return false;
    const parent = parentFolderPath(node.path);
    return !isSamePath(entry.folder.path, parent);
  });
  if (!candidates.length) {
    treeStatus = "There is no other folder to move this item into.";
    changed();
    return;
  }
  const target = await askMove(`Move ${node.name}`, candidates, candidates[0]?.folder.path ?? "");
  if (!target) return;
  const oldPath = node.path;
  try {
    const moved = await api.moveDocument({ projectPath, path: node.path, targetParentPath: target });
    if (openDoc && isInside(openDoc.path, oldPath)) {
      const suffix = openDoc.path.slice(oldPath.length);
      openDoc.path = `${moved.path}${suffix}`;
    }
    await refreshTree();
    selectedNode = findNode(tree, moved.path) ?? selectedNode;
    if (openDoc) {
      changed();
      void loadChatForDocument();
    }
    clearNotice();
  } catch (error) {
    treeStatus = messageOf(error, "Could not move the item.");
    changed();
  }
}

export async function deleteItem() {
  const projectPath = project();
  const node = selectedNode;
  if (!projectPath || !node) return;
  const question = node.type === "folder"
    ? `Delete the folder "${node.name}" and everything inside it from the project?`
    : `Delete "${node.name}" from the project?`;
  if (!window.confirm(question)) return;
  try {
    const deletedPath = node.path;
    await api.deleteDocument({ projectPath, path: node.path });
    if (openDoc && isInside(openDoc.path, deletedPath)) {
      openDoc = undefined;
      chatTurns = [];
      pendingChanges = [];
      changed();
    }
    selectedNode = undefined;
    await refreshTree();
    clearNotice();
  } catch (error) {
    treeStatus = messageOf(error, "Could not delete the item.");
    changed();
  }
}

// ----- Search ----------------------------------------------------------------

export function hideSearchResults() {
  searchResults = undefined;
  changed();
}

async function runSearch(query: string) {
  const projectPath = project();
  const sequence = ++searchSequence;
  if (!projectPath || !query.trim()) {
    hideSearchResults();
    return;
  }
  try {
    const hits = await api.searchDocuments({ projectPath, query: query.trim() });
    if (sequence !== searchSequence) return;
    searchResults = { hits };
    changed();
  } catch (error) {
    if (sequence !== searchSequence) return;
    searchResults = { hits: [], error: messageOf(error, "Could not search documents.") };
    changed();
  }
}

export function searchFor(query: string) {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void runSearch(query), 200);
}

// ----- Document chat ---------------------------------------------------------

async function loadProfiles() {
  try {
    profiles = await api.chatProfiles();
  } catch {
    profiles = [];
  }
  if (!profiles.some((profile) => profile.id === selectedProvider)) selectedProvider = "";
  changed();
}

async function loadChatForDocument() {
  const projectPath = project();
  const doc = openDoc;
  if (!projectPath || !doc) {
    chatTurns = [];
    pendingChanges = [];
    changed();
    return;
  }
  const path = doc.path;
  try {
    const [history, pending] = await Promise.all([
      api.documentChatHistory({ projectPath, documentPath: path }),
      api.documentChatPending({ projectPath, documentPath: path }),
    ]);
    if (!openDoc || !isSamePath(openDoc.path, path)) return;
    chatTurns = history;
    pendingChanges = pending;
    chatStatus = "";
  } catch (error) {
    if (openDoc && isSamePath(openDoc.path, path)) {
      chatStatus = messageOf(error, "Could not load the document chat.");
    }
  }
  changed();
}

function setChatStatus(message: string) {
  chatStatus = message;
  changed();
}

export function chooseProvider(id: string) {
  selectedProvider = id;
  changed();
}

export async function sendChat(field: HTMLTextAreaElement, provider: HTMLSelectElement) {
  const projectPath = project();
  const doc = openDoc;
  const message = field.value.trim();
  if (!projectPath || !doc) {
    setChatStatus("Open a document first.");
    return;
  }
  if (chatBusy) return;
  if (!selectedProvider) {
    setChatStatus("Choose a chat connection first.");
    provider.focus();
    return;
  }
  if (!message) {
    setChatStatus("Enter a message for the document chat.");
    field.focus();
    return;
  }
  chatBusy = true;
  const path = doc.path;
  const providerId = selectedProvider;
  setChatStatus("Waiting for the provider…");
  changed();
  try {
    const reply = await api.sendDocumentChat({ projectPath, documentPath: path, providerId, message });
    if (field.value.trim() === message) field.value = "";
    if (openDoc && isSamePath(openDoc.path, path)) {
      await loadChatForDocument();
      setChatStatus(reply.proposedChange
        ? "Review the proposed change, then apply or discard it."
        : "The reply did not change the document.");
    }
  } catch (error) {
    setChatStatus(messageOf(error, "Could not send the message."));
  } finally {
    chatBusy = false;
    changed();
  }
}

export async function applyChange(changeId: string) {
  const projectPath = project();
  const doc = openDoc;
  if (!projectPath || !doc || chatBusy) return;
  if (isDirty()) {
    setChatStatus("Save or discard your unsaved edits before applying a proposed change.");
    return;
  }
  chatBusy = true;
  localWritePath = doc.path;
  setChatStatus("Applying the proposed change…");
  changed();
  try {
    const content = await api.applyDocumentChat({ projectPath, documentPath: doc.path, changeId });
    if (openDoc === doc) {
      doc.value = content.value;
      doc.savedValue = content.value;
      doc.mtimeMs = content.mtimeMs;
      doc.external = undefined;
      doc.missing = false;
    }
    await refreshTree();
    clearNotice();
    await loadChatForDocument();
    setChatStatus("Applied the proposed change. Use Undo last apply to restore the previous text.");
  } catch (error) {
    setChatStatus(messageOf(error, "Could not apply the proposed change."));
  } finally {
    chatBusy = false;
    if (localWritePath && isSamePath(localWritePath, doc.path)) localWritePath = undefined;
    changed();
  }
}

export async function discardChange(changeId: string) {
  const projectPath = project();
  const doc = openDoc;
  if (!projectPath || !doc || chatBusy) return;
  chatBusy = true;
  changed();
  try {
    await api.discardDocumentChat({ projectPath, documentPath: doc.path, changeId });
    await loadChatForDocument();
    setChatStatus("Discarded the proposed change.");
  } catch (error) {
    setChatStatus(messageOf(error, "Could not discard the proposed change."));
  } finally {
    chatBusy = false;
    changed();
  }
}

export async function undoChange() {
  const projectPath = project();
  const doc = openDoc;
  if (!projectPath || !doc || chatBusy) return;
  if (isDirty()) {
    setChatStatus("Save or discard your unsaved edits before undoing a change.");
    return;
  }
  chatBusy = true;
  localWritePath = doc.path;
  setChatStatus("Undoing the last applied change…");
  changed();
  try {
    const content = await api.undoDocumentChat({ projectPath, documentPath: doc.path });
    if (openDoc === doc) {
      doc.value = content.value;
      doc.savedValue = content.value;
      doc.mtimeMs = content.mtimeMs;
      doc.external = undefined;
      doc.missing = false;
    }
    await refreshTree();
    clearNotice();
    await loadChatForDocument();
    setChatStatus("Restored the document text from before the last applied change.");
  } catch (error) {
    setChatStatus(messageOf(error, "Could not undo the last applied change."));
  } finally {
    chatBusy = false;
    if (localWritePath && isSamePath(localWritePath, doc.path)) localWritePath = undefined;
    changed();
  }
}

// ----- Project and tab lifecycle --------------------------------------------

function resetForProject() {
  tree = [];
  flatFolders = [];
  selectedNode = undefined;
  activeFolder = undefined;
  openDoc = undefined;
  previewOn = false;
  collapsedFolders = new Set<string>();
  chatTurns = [];
  pendingChanges = [];
  selectedProvider = "";
  setChatStatus("");
  hideSearchResults();
}

/** Loads the current project's documents. Called each time the tab opens. */
export function openDocuments() {
  const projectPath = project();
  if (!projectPath) {
    loadedProject = undefined;
    resetForProject();
    clearNotice();
    changed();
    return;
  }
  if (loadedProject && !isSamePath(loadedProject, projectPath)) {
    // Keep unsaved edits in memory per document instead of discarding them on a project switch.
    if (openDoc && isDirty() && loadedProject) {
      drafts.set(openDoc.path.toLowerCase(), {
        projectPath: loadedProject, value: openDoc.value, savedValue: openDoc.savedValue, mtimeMs: openDoc.mtimeMs,
      });
    }
    resetForProject();
  }
  loadedProject = projectPath;
  changed();
  void refreshTree().then(() => checkExternal());
  void loadProfiles();
}

export function refreshDocuments() {
  void refreshTree().then(() => checkExternal());
}

/** Connects the view to file changes and to the app's selected project. */
export function startDocuments(projectPath: () => string | undefined) {
  projectPathOf = projectPath;
  api.onDocumentChanged((event) => {
    if (!loadedProject || !isSamePath(event.projectPath, loadedProject)) return;
    if (localWritePath && isSamePath(event.path, localWritePath)) return;
    refreshDocuments();
  });
  window.addEventListener("focus", () => {
    if (document.body.dataset.view === "documents") void checkExternal();
  });
  changed();
}

export interface DocumentBanner {
  message: string;
  actions: Array<{ label: string; primary?: boolean; run: () => void }>;
}

/** The one message shown above the editor, most urgent first. */
function banner(): DocumentBanner | undefined {
  const doc = openDoc;
  if (editorNotice) return { message: editorNotice, actions: [{ label: "Dismiss", run: clearNotice }] };
  if (doc?.external) {
    const external = doc.external;
    return { message: "This document changed on disk since you opened it.", actions: [
      { label: "Reload from disk", run: () => {
        doc.value = external.value;
        doc.savedValue = external.value;
        doc.mtimeMs = external.mtimeMs;
        doc.external = undefined;
        changed();
      } },
      { label: "Keep my version", primary: true, run: () => void overwriteExternal(external) },
      { label: "Cancel", run: () => { doc.external = undefined; changed(); } },
    ] };
  }
  if (doc?.missing) {
    return { message: "This document was removed on disk. Reload the folder to see its current files.", actions: [
      { label: "Dismiss", run: () => { doc.missing = false; changed(); } },
    ] };
  }
  const folder = selectedNode?.type === "folder" ? selectedNode : undefined;
  const overview = folder ?? (doc && fileName(doc.path).toLowerCase() === "overview.md" ? folderForPath(doc.path) : undefined);
  if (folder?.overviewMissing) {
    return { message: "This folder has no overview.md.", actions: [
      { label: "Restore overview", primary: true, run: () => void refreshOverviewFor(folder, true) },
    ] };
  }
  if (overview?.overviewStale) {
    return { message: "The listing in overview.md is out of date.", actions: [
      { label: "Refresh overview", primary: true, run: () => void refreshOverviewFor(overview, false) },
    ] };
  }
  return undefined;
}

/** Everything the documents components show. Call it only while rendering. */
export function useDocuments() {
  signal.use();
  return {
    projectPath: project(), loadedProject, tree, selectedNode, activeFolder, openDoc, previewOn, collapsedFolders,
    profiles, selectedProvider, chatTurns, pendingChanges, chatBusy, namePrompt, movePrompt, treeStatus, chatStatus, searchResults,
    banner: banner(),
  };
}
