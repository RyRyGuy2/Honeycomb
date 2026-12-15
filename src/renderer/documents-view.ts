import type {
  ChatProfile, DocumentChatTurn, DocumentContent, DocumentFolder, DocumentNode,
  HoneycombApi, ProposedDocumentChange, SearchResult,
} from "../shared/contracts.js";
import { parentFolderPath } from "../shared/documents.js";

interface DocumentsViewOptions {
  projectPath: () => string | undefined;
}

export interface DocumentsView {
  /** Loads the current project's documents and refreshes the panel. Called when the tab opens. */
  open(): void;
}

interface OpenDocument {
  path: string;
  value: string;
  savedValue: string;
  mtimeMs: number;
  saving: boolean;
  external?: DocumentContent;
  missing?: boolean;
}

interface FolderEntry {
  folder: DocumentFolder;
  depth: number;
}

function get(id: string): HTMLElement;
function get<T extends HTMLElement>(id: string, type: new () => T): T;
function get(id: string, elementType: new () => HTMLElement = HTMLElement): HTMLElement {
  const node = document.getElementById(id);
  if (!(node instanceof elementType)) throw new Error(`Missing or unexpected element: ${id}`);
  return node;
}

function create<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className?: string, text?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function messageOf(error: unknown, fallback: string) {
  if (error instanceof Error) return error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
  return fallback;
}

function fileName(path: string) {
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

export function createDocumentsView(api: HoneycombApi, options: DocumentsViewOptions): DocumentsView {
  const markdown = window.markdownit({ html: false });
  markdown.disable("image");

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

  let nameResolver: ((value: string | undefined) => void) | undefined;
  let moveResolver: ((value: string | undefined) => void) | undefined;

  const nameDialog = get("document-name-dialog", HTMLDialogElement);
  const nameInput = get("document-dialog-input", HTMLInputElement);
  const moveDialog = get("document-move-dialog", HTMLDialogElement);
  const moveTarget = get("document-move-target", HTMLSelectElement);

  function project() {
    return options.projectPath();
  }

  function isDirty() {
    return Boolean(openDoc && openDoc.value !== openDoc.savedValue);
  }

  // ----- Name and move dialogs -------------------------------------------------

  function askName(title: string, label: string, confirmText: string, initial: string) {
    get("document-dialog-title").textContent = title;
    get("document-dialog-label").textContent = label;
    get("document-dialog-confirm").textContent = confirmText;
    get("document-dialog-status").textContent = "";
    nameInput.value = initial;
    nameDialog.showModal();
    nameInput.focus();
    nameInput.select();
    return new Promise<string | undefined>((resolve) => { nameResolver = resolve; });
  }

  function finishName(value: string | undefined) {
    const resolver = nameResolver;
    nameResolver = undefined;
    if (nameDialog.open) nameDialog.close();
    resolver?.(value);
  }

  get("document-dialog-confirm", HTMLButtonElement).addEventListener("click", () => {
    const value = nameInput.value.trim();
    if (!value) {
      get("document-dialog-status").textContent = "Enter a name.";
      nameInput.focus();
      return;
    }
    finishName(value);
  });
  get("document-dialog-cancel", HTMLButtonElement).addEventListener("click", () => finishName(undefined));
  nameDialog.addEventListener("cancel", (event) => { event.preventDefault(); finishName(undefined); });
  nameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      get("document-dialog-confirm", HTMLButtonElement).click();
    }
  });

  function askMove(title: string, folders: readonly FolderEntry[], targetValue: string) {
    get("document-move-title").textContent = title;
    get("document-move-status").textContent = "";
    moveTarget.replaceChildren();
    for (const entry of folders) {
      const option = create("option", undefined, `${"— ".repeat(entry.depth)}${entry.folder.name}`);
      option.value = entry.folder.path;
      moveTarget.append(option);
    }
    if (targetValue) moveTarget.value = targetValue;
    moveDialog.showModal();
    return new Promise<string | undefined>((resolve) => { moveResolver = resolve; });
  }

  function finishMove(value: string | undefined) {
    const resolver = moveResolver;
    moveResolver = undefined;
    if (moveDialog.open) moveDialog.close();
    resolver?.(value);
  }
  get("document-move-confirm", HTMLButtonElement).addEventListener("click", () => finishMove(moveTarget.value || undefined));
  get("document-move-cancel", HTMLButtonElement).addEventListener("click", () => finishMove(undefined));
  moveDialog.addEventListener("cancel", (event) => { event.preventDefault(); finishMove(undefined); });

  // ----- Tree ------------------------------------------------------------------

  function updateActionButtons() {
    const hasSelection = Boolean(selectedNode);
    get("documents-rename", HTMLButtonElement).disabled = !hasSelection;
    get("documents-move", HTMLButtonElement).disabled = !hasSelection;
    get("documents-delete", HTMLButtonElement).disabled = !hasSelection;
    get("documents-new-folder", HTMLButtonElement).disabled = !project() || !tree.length;
    get("documents-new-document", HTMLButtonElement).disabled = !project() || !tree.length;
  }

  function renderTree() {
    const container = get("document-tree");
    const status = get("documents-tree-status");
    container.replaceChildren();
    if (!loadedProject) {
      status.textContent = "Open a project in Chats to work with documents.";
      updateActionButtons();
      return;
    }
    if (!tree.length) {
      status.textContent = "No documents yet. Use + Folder or + Document to start.";
      updateActionButtons();
      return;
    }
    status.textContent = "";
    for (const node of tree) container.append(renderTreeNode(node));
    updateActionButtons();
  }

  function renderTreeNode(node: DocumentNode): HTMLElement {
    const wrapper = create("div", "document-tree-node");
    wrapper.setAttribute("role", "treeitem");
    if (node.type === "folder") wrapper.setAttribute("aria-expanded", String(!collapsedFolders.has(node.path)));
    const row = create("div", "document-tree-row");
    if (node.type === "folder") {
      const collapsed = collapsedFolders.has(node.path);
      const toggle = create("button", "document-tree-toggle", collapsed ? "▸" : "▾");
      toggle.type = "button";
      toggle.setAttribute("aria-label", collapsed ? `Expand ${node.name}` : `Collapse ${node.name}`);
      toggle.setAttribute("aria-expanded", String(!collapsed));
      toggle.addEventListener("click", (event) => {
        event.stopPropagation();
        if (collapsedFolders.has(node.path)) collapsedFolders.delete(node.path);
        else collapsedFolders.add(node.path);
        renderTree();
      });
      row.append(toggle);
    } else {
      row.append(create("span", "document-tree-spacer"));
    }
    const label = create("button", "document-tree-label");
    label.type = "button";
    label.dataset.path = node.path;
    label.title = node.name;
    label.append(create("span", "document-tree-name", node.name));
    if (selectedNode && isSamePath(selectedNode.path, node.path)) {
      label.classList.add("selected");
      label.setAttribute("aria-current", "true");
    }
    if (node.type === "folder") {
      if (node.overviewMissing) label.append(create("span", "document-tree-badge", "overview missing"));
      else if (node.overviewStale) label.append(create("span", "document-tree-badge", "overview stale"));
      label.addEventListener("click", () => void openFolder(node));
    } else {
      label.addEventListener("click", () => void openDocument(node.path));
    }
    row.append(label);
    wrapper.append(row);
    if (node.type === "folder") {
      const children = create("div", "document-tree-children");
      if (collapsedFolders.has(node.path)) children.hidden = true;
      for (const child of node.children) children.append(renderTreeNode(child));
      wrapper.append(children);
    }
    return wrapper;
  }

  function folderForPath(path: string) {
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
      renderTree();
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
      renderTree();
      renderBanner();
    } catch (error) {
      get("documents-tree-status").textContent = messageOf(error, "Could not load documents.");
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
    renderEditor();
    renderBanner();
    const folder = folderForPath(content.path);
    if (folder) activeFolder = folder;
    if (!keepSelection) {
      const node = findNode(tree, content.path);
      if (node) selectedNode = node;
    } else if (folder) {
      const folderNode = findNode(tree, folder.path);
      if (folderNode) selectedNode = folderNode;
    }
    renderTree();
    void loadChatForDocument();
  }

  function renderEditor() {
    const title = get("document-editor-title");
    const path = get("document-path");
    const textarea = get("document-editor", HTMLTextAreaElement);
    const preview = get("document-preview");
    const save = get("document-save", HTMLButtonElement);
    const toggle = get("document-preview-toggle", HTMLButtonElement);
    const state = get("document-save-state");
    if (!openDoc) {
      title.textContent = activeFolder ? activeFolder.name : "No document open";
      path.textContent = activeFolder ? activeFolder.path : "";
      textarea.value = "";
      textarea.hidden = true;
      preview.hidden = true;
      preview.replaceChildren();
      state.textContent = "No document";
      save.disabled = true;
      toggle.disabled = true;
      toggle.textContent = "Preview";
      toggle.setAttribute("aria-pressed", "false");
      return;
    }
    title.textContent = fileName(openDoc.path);
    path.textContent = openDoc.path;
    textarea.value = openDoc.value;
    textarea.hidden = previewOn;
    preview.hidden = !previewOn;
    toggle.disabled = false;
    toggle.textContent = previewOn ? "Source" : "Preview";
    toggle.setAttribute("aria-pressed", String(previewOn));
    if (previewOn) preview.innerHTML = markdown.render(openDoc.value);
    state.textContent = openDoc.saving ? "Saving…" : openDoc.value === openDoc.savedValue ? "Saved" : "Unsaved";
    save.disabled = openDoc.saving || openDoc.value === openDoc.savedValue;
  }

  function updateSaveControls() {
    if (!openDoc) {
      renderEditor();
      return;
    }
    const state = get("document-save-state");
    const save = get("document-save", HTMLButtonElement);
    state.textContent = openDoc.saving ? "Saving…" : openDoc.value === openDoc.savedValue ? "Saved" : "Unsaved";
    save.disabled = openDoc.saving || openDoc.value === openDoc.savedValue;
  }

  function showEditorBanner(message: string, buttons: Array<{ label: string; primary?: boolean; run: () => void }>) {
    const banner = get("document-banner");
    banner.replaceChildren();
    banner.append(create("span", "document-banner-text", message));
    for (const entry of buttons) {
      const button = create("button", entry.primary ? "button button-small button-primary" : "button button-small", entry.label);
      button.type = "button";
      button.addEventListener("click", entry.run);
      banner.append(button);
    }
    banner.hidden = false;
  }

  function renderBanner() {
    const banner = get("document-banner");
    const doc = openDoc;
    if (doc?.external) {
      const external = doc.external;
      showEditorBanner("This document changed on disk since you opened it.", [
        { label: "Reload from disk", run: () => {
          if (!openDoc) return;
          openDoc.value = external.value;
          openDoc.savedValue = external.value;
          openDoc.mtimeMs = external.mtimeMs;
          openDoc.external = undefined;
          renderEditor();
          renderBanner();
        } },
        { label: "Keep my version", primary: true, run: () => void overwriteExternal(external) },
        { label: "Cancel", run: () => { if (openDoc) openDoc.external = undefined; renderBanner(); } },
      ]);
      return;
    }
    if (doc?.missing) {
      showEditorBanner("This document was removed on disk. Reload the folder to see its current files.", [
        { label: "Dismiss", run: () => { if (openDoc) openDoc.missing = false; renderBanner(); } },
      ]);
      return;
    }
    const selectedFolder = selectedNode?.type === "folder" ? selectedNode : undefined;
    const overviewFolder = selectedFolder
      ?? (doc && fileName(doc.path).toLowerCase() === "overview.md" ? folderForPath(doc.path) : undefined);
    if (selectedFolder?.overviewMissing) {
      showEditorBanner("This folder has no overview.md.", [
        { label: "Restore overview", primary: true, run: () => void refreshOverviewFor(selectedFolder, true) },
      ]);
      return;
    }
    if (overviewFolder?.overviewStale) {
      showEditorBanner("The listing in overview.md is out of date.", [
        { label: "Refresh overview", primary: true, run: () => void refreshOverviewFor(overviewFolder, false) },
      ]);
      return;
    }
    banner.replaceChildren();
    banner.hidden = true;
  }

  async function refreshOverviewFor(folder: DocumentFolder, openAfter: boolean) {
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
      showEditorBanner(messageOf(error, "Could not refresh the overview."), [
        { label: "Dismiss", run: () => renderBanner() },
      ]);
    } finally {
      if (localWritePath && isSamePath(localWritePath, overviewPath)) localWritePath = undefined;
    }
  }

  async function checkExternal(forceBanner: boolean) {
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
        renderBanner();
      } else if (disk.value === doc.savedValue) {
        // Only the timestamp moved; keep local edits and use the fresh version for the next save.
        doc.mtimeMs = disk.mtimeMs;
        doc.external = undefined;
        renderBanner();
      } else if (disk.value === doc.value) {
        doc.savedValue = disk.value;
        doc.mtimeMs = disk.mtimeMs;
        doc.external = undefined;
        renderEditor();
        renderBanner();
      } else {
        doc.external = disk;
        renderBanner();
      }
    } catch (error) {
      if (openDoc !== doc) return;
      const message = messageOf(error, "");
      if (/no longer exists|not a document/i.test(message)) {
        doc.missing = true;
        doc.external = undefined;
        if (forceBanner || !get("documents").hidden) renderBanner();
      }
    }
  }

  async function overwriteExternal(external: DocumentContent) {
    const doc = openDoc;
    const projectPath = project();
    if (!doc || !projectPath) return;
    doc.saving = true;
    localWritePath = doc.path;
    updateSaveControls();
    try {
      const content = await api.writeDocument({ projectPath, path: doc.path, value: doc.value, expectMtimeMs: external.mtimeMs });
      if (openDoc === doc) {
        doc.mtimeMs = content.mtimeMs;
        doc.savedValue = content.value;
        doc.external = undefined;
        doc.missing = false;
      }
      await refreshTree();
      renderEditor();
    } catch (error) {
      if (openDoc === doc) doc.saving = false;
      await checkExternal(true);
      updateSaveControls();
      if (openDoc === doc && !doc.external) {
        showEditorBanner(messageOf(error, "Could not save the document."), [{ label: "Dismiss", run: () => renderBanner() }]);
      }
    } finally {
      if (localWritePath && isSamePath(localWritePath, doc.path)) localWritePath = undefined;
    }
  }

  async function saveDocument() {
    const doc = openDoc;
    const projectPath = project();
    if (!doc || !projectPath || doc.saving || doc.value === doc.savedValue) return;
    doc.saving = true;
    localWritePath = doc.path;
    updateSaveControls();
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
      renderEditor();
    } catch (error) {
      if (openDoc === doc) doc.saving = false;
      await checkExternal(true);
      updateSaveControls();
      if (openDoc === doc && !doc.external && !doc.missing) {
        showEditorBanner(messageOf(error, "Could not save the document."), [{ label: "Dismiss", run: () => renderBanner() }]);
      }
    } finally {
      if (localWritePath && isSamePath(localWritePath, doc.path)) localWritePath = undefined;
    }
  }

  get("document-editor", HTMLTextAreaElement).addEventListener("input", (event) => {
    if (!openDoc) return;
    openDoc.value = (event.currentTarget as HTMLTextAreaElement).value;
    updateSaveControls();
  });
  get("document-save", HTMLButtonElement).addEventListener("click", () => void saveDocument());
  get("document-preview-toggle", HTMLButtonElement).addEventListener("click", () => {
    if (!openDoc) return;
    previewOn = !previewOn;
    renderEditor();
  });
  get("document-editor", HTMLTextAreaElement).addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void saveDocument();
    }
  });

  // ----- Open, create, rename, move, delete -----------------------------------

  async function openDocument(path: string, confirmed = false, keepSelection = false) {
    const projectPath = project();
    if (!projectPath) return;
    if (openDoc && isSamePath(openDoc.path, path)) {
      renderBanner();
      return;
    }
    if (!confirmed && openDoc && isDirty()) {
      if (!window.confirm(`Discard unsaved changes to ${fileName(openDoc.path)}?`)) return;
    }
    try {
      const content = await api.readDocument({ projectPath, path });
      openDocumentFromContent(content, keepSelection);
    } catch (error) {
      showEditorBanner(messageOf(error, "Could not open the document."), [
        { label: "Dismiss", run: () => renderBanner() },
      ]);
    }
  }

  async function openFolder(folder: DocumentFolder) {
    if (!project()) return;
    if (openDoc && isDirty() && !isSamePath(openDoc.path, joinPath(folder.path, "overview.md"))) {
      if (!window.confirm(`Discard unsaved changes to ${fileName(openDoc.path)}?`)) return;
    }
    selectedNode = folder;
    activeFolder = folder;
    renderTree();
    if (folder.overviewMissing) {
      openDoc = undefined;
      chatTurns = [];
      pendingChanges = [];
      renderEditor();
      renderBanner();
      renderChat();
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

  get("documents-new-folder", HTMLButtonElement).addEventListener("click", async () => {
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
      get("documents-tree-status").textContent = messageOf(error, "Could not create the folder.");
    }
  });

  get("documents-new-document", HTMLButtonElement).addEventListener("click", async () => {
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
      renderTree();
      if (!isDirty()) await openDocument(created.path, true);
      else renderBanner();
    } catch (error) {
      get("documents-tree-status").textContent = messageOf(error, "Could not create the document.");
    }
  });

  get("documents-rename", HTMLButtonElement).addEventListener("click", async () => {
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
        renderEditor();
        void loadChatForDocument();
      }
      renderBanner();
    } catch (error) {
      get("documents-tree-status").textContent = messageOf(error, "Could not rename the item.");
    }
  });

  get("documents-move", HTMLButtonElement).addEventListener("click", async () => {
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
      get("documents-tree-status").textContent = "There is no other folder to move this item into.";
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
        renderEditor();
        void loadChatForDocument();
      }
      renderBanner();
    } catch (error) {
      get("documents-tree-status").textContent = messageOf(error, "Could not move the item.");
    }
  });

  get("documents-delete", HTMLButtonElement).addEventListener("click", async () => {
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
        renderEditor();
        renderChat();
      }
      selectedNode = undefined;
      await refreshTree();
      renderBanner();
    } catch (error) {
      get("documents-tree-status").textContent = messageOf(error, "Could not delete the item.");
    }
  });

  // ----- Search ----------------------------------------------------------------

  function hideSearchResults() {
    const results = get("document-search-results");
    results.replaceChildren();
    results.hidden = true;
  }

  async function runSearch(query: string) {
    const projectPath = project();
    const sequence = ++searchSequence;
    const results = get("document-search-results");
    if (!projectPath || !query.trim()) {
      hideSearchResults();
      return;
    }
    try {
      const hits = await api.searchDocuments({ projectPath, query: query.trim() });
      if (sequence !== searchSequence) return;
      results.replaceChildren();
      if (!hits.length) {
        results.append(create("p", "connector-note", "No documents match this search."));
      } else {
        for (const hit of hits) results.append(renderSearchResult(hit));
      }
      results.hidden = false;
    } catch (error) {
      if (sequence !== searchSequence) return;
      results.replaceChildren(create("p", "connector-note", messageOf(error, "Could not search documents.")));
      results.hidden = false;
    }
  }

  function renderSearchResult(hit: SearchResult) {
    const button = create("button", "document-search-result");
    button.type = "button";
    button.append(create("span", "document-search-name", hit.name));
    button.append(create("span", "document-search-folder", parentFolderPath(hit.path)));
    if (hit.snippet) button.append(create("span", "document-search-snippet", hit.snippet));
    button.addEventListener("click", () => {
      hideSearchResults();
      void openDocument(hit.path);
    });
    return button;
  }

  get("documents-search", HTMLInputElement).addEventListener("input", (event) => {
    const query = (event.currentTarget as HTMLInputElement).value;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void runSearch(query), 200);
  });

  // ----- Document chat ---------------------------------------------------------

  function renderProviderOptions() {
    const select = get("document-chat-provider", HTMLSelectElement);
    select.replaceChildren();
    const placeholder = create("option", undefined, profiles.length ? "Choose a chat connection" : "No saved chat connections");
    placeholder.value = "";
    select.append(placeholder);
    for (const profile of profiles) {
      const details = profile.model || profile.manualModel || "no model selected";
      const option = create("option", undefined, `${profile.name} · ${details}`);
      option.value = profile.id;
      select.append(option);
    }
    if (!profiles.some((profile) => profile.id === selectedProvider)) selectedProvider = "";
    select.value = selectedProvider;
    select.disabled = !openDoc || !profiles.length;
  }

  async function loadProfiles() {
    try {
      profiles = await api.chatProfiles();
    } catch {
      profiles = [];
    }
    renderProviderOptions();
    renderChat();
  }

  function renderChange(change: ProposedDocumentChange) {
    const article = create("article", "document-change");
    article.append(create("h3", undefined, `Proposed change · ${fileName(change.documentPath)}`));
    const pre = create("pre", "diff-patch document-change-diff", change.diff ?? "(No diff preview available.)");
    pre.tabIndex = 0;
    article.append(pre);
    const actions = create("div", "workflow-actions");
    const apply = create("button", "button button-small button-primary", "Apply");
    apply.type = "button";
    apply.disabled = chatBusy;
    apply.addEventListener("click", () => void applyChange(change.changeId));
    const discard = create("button", "button button-small", "Discard");
    discard.type = "button";
    discard.disabled = chatBusy;
    discard.addEventListener("click", () => void discardChange(change.changeId));
    actions.append(apply, discard);
    article.append(actions);
    return article;
  }

  function renderChat() {
    const provider = get("document-chat-provider", HTMLSelectElement);
    const note = get("document-chat-note");
    const transcript = get("document-chat-transcript");
    const proposal = get("document-chat-proposal");
    const message = get("document-chat-message", HTMLTextAreaElement);
    const send = get("document-chat-send", HTMLButtonElement);
    const undo = get("document-chat-undo", HTMLButtonElement);
    provider.disabled = !openDoc || !profiles.length || chatBusy;
    provider.value = selectedProvider;
    message.disabled = !openDoc || chatBusy;
    send.disabled = !openDoc || chatBusy || !selectedProvider;
    undo.disabled = !openDoc || chatBusy;
    note.textContent = !profiles.length
      ? "Add a chat connection in Connectors to use document chat."
      : "Uses your saved chat connections. The provider sees the open document and its folder overviews.";
    transcript.replaceChildren();
    proposal.replaceChildren();
    if (!openDoc) {
      transcript.append(create("p", "connector-note", "Open a document to ask a chat connection for an edit."));
      proposal.hidden = true;
      return;
    }
    if (!chatTurns.length) {
      transcript.append(create("p", "connector-note", "Ask for an edit to this document. Proposed changes appear here before they are applied."));
    }
    for (const turn of chatTurns) {
      const item = create("div", "document-chat-turn");
      item.dataset.role = turn.role;
      item.append(create("span", "document-chat-role", turn.role === "user" ? "You" : "Provider"));
      item.append(create("div", "document-chat-text", turn.text));
      transcript.append(item);
    }
    if (pendingChanges.length) {
      for (const change of pendingChanges) proposal.append(renderChange(change));
      proposal.hidden = false;
    } else {
      proposal.hidden = true;
    }
  }

  async function loadChatForDocument() {
    const projectPath = project();
    const doc = openDoc;
    if (!projectPath || !doc) {
      chatTurns = [];
      pendingChanges = [];
      renderChat();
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
      get("document-chat-status").textContent = "";
    } catch (error) {
      if (openDoc && isSamePath(openDoc.path, path)) {
        get("document-chat-status").textContent = messageOf(error, "Could not load the document chat.");
      }
    }
    renderChat();
  }

  function setChatStatus(message: string) {
    get("document-chat-status").textContent = message;
  }

  get("document-chat-provider", HTMLSelectElement).addEventListener("change", (event) => {
    selectedProvider = (event.currentTarget as HTMLSelectElement).value;
    renderChat();
  });

  get("document-chat-form", HTMLFormElement).addEventListener("submit", async (event) => {
    event.preventDefault();
    const projectPath = project();
    const doc = openDoc;
    const field = get("document-chat-message", HTMLTextAreaElement);
    const message = field.value.trim();
    if (!projectPath || !doc) {
      setChatStatus("Open a document first.");
      return;
    }
    if (chatBusy) return;
    if (!selectedProvider) {
      setChatStatus("Choose a chat connection first.");
      providerFocus();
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
    renderChat();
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
      renderChat();
    }
  });

  function providerFocus() {
    get("document-chat-provider", HTMLSelectElement).focus();
  }

  async function applyChange(changeId: string) {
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
    renderChat();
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
      renderEditor();
      renderBanner();
      await loadChatForDocument();
      setChatStatus("Applied the proposed change. Use Undo last apply to restore the previous text.");
    } catch (error) {
      setChatStatus(messageOf(error, "Could not apply the proposed change."));
    } finally {
      chatBusy = false;
      if (localWritePath && isSamePath(localWritePath, doc.path)) localWritePath = undefined;
      renderChat();
    }
  }

  async function discardChange(changeId: string) {
    const projectPath = project();
    const doc = openDoc;
    if (!projectPath || !doc || chatBusy) return;
    chatBusy = true;
    renderChat();
    try {
      await api.discardDocumentChat({ projectPath, documentPath: doc.path, changeId });
      await loadChatForDocument();
      setChatStatus("Discarded the proposed change.");
    } catch (error) {
      setChatStatus(messageOf(error, "Could not discard the proposed change."));
    } finally {
      chatBusy = false;
      renderChat();
    }
  }

  get("document-chat-undo", HTMLButtonElement).addEventListener("click", async () => {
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
    renderChat();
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
      renderEditor();
      renderBanner();
      await loadChatForDocument();
      setChatStatus("Restored the document text from before the last applied change.");
    } catch (error) {
      setChatStatus(messageOf(error, "Could not undo the last applied change."));
    } finally {
      chatBusy = false;
      if (localWritePath && isSamePath(localWritePath, doc.path)) localWritePath = undefined;
      renderChat();
    }
  });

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

  function renderSidebar() {
    const projectPath = project();
    get("documents-project-note").textContent = projectPath
      ? `Project: ${projectPath}`
      : "Open a project in Chats to work with documents.";
  }

  function open() {
    renderSidebar();
    const projectPath = project();
    if (!projectPath) {
      loadedProject = undefined;
      resetForProject();
      renderTree();
      renderEditor();
      renderBanner();
      renderChat();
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
    renderEditor();
    renderChat();
    void refreshTree().then(() => checkExternal(false));
    void loadProfiles();
  }

  get("documents-refresh", HTMLButtonElement).addEventListener("click", () => {
    void refreshTree().then(() => checkExternal(false));
    void loadProfiles();
  });
  get("documents-refresh-tree", HTMLButtonElement).addEventListener("click", () => {
    void refreshTree().then(() => checkExternal(false));
  });

  api.onDocumentChanged((event) => {
    if (!loadedProject || !isSamePath(event.projectPath, loadedProject)) return;
    if (localWritePath && isSamePath(event.path, localWritePath)) return;
    void refreshTree().then(() => checkExternal(false));
  });

  window.addEventListener("focus", () => {
    if (get("documents").hidden) return;
    void checkExternal(false);
  });

  renderTree();
  renderEditor();
  renderChat();
  renderSidebar();

  return { open };
}
