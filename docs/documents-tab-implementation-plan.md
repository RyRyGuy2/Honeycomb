# Honeycomb Documents Tab — implementation plan

**Status:** Implemented on dev, 15 December 2026 (automated tests pass; fixture desktop visual smoke passed; live document chat and apply still open).  
**Scope:** v1 document workspace per Honeycomb project: nested folders and `.md` documents, a per-folder `overview.md`, a three-panel view (folder tree, document editor, document chat), manual edit/save with dirty-state and external-change protection, document-scoped search, and chat-assisted editing with existing chat providers. Deferred: images, rich document formats, real-time collaboration, automatic coding workflows.

## 1. Feature summary

The Documents tab gives each Honeycomb project a lightweight workspace for organizing, reading, and editing project documents:

- **Folder organization:** nested sections, create/rename/move/delete for documents and folders, `.md` documents only initially.
- **Folder overviews:** every folder, including the documents root, has exactly one `overview.md` explaining the folder and listing its immediate documents and subfolders with relative links and short descriptions. Overviews are created with the folder and kept current by Honeycomb; user-written descriptions are preserved.
- **Agent navigation:** agents must read a folder's `overview.md` before opening any other document in that folder, recursively for subfolders. This is an operational rule enforced through Honeycomb's document-access features and documented for external agents and raw-file tools; the filename alone cannot enforce it.
- **Manual editing:** open any Markdown document, edit it with a readable preview, save to the real project file, persist across restarts, protect unsaved edits when switching documents, and flag external changes instead of silently overwriting.
- **Document chat:** right-side panel where the user selects a chat provider (reusing Honeycomb's existing connections, including Microsoft Copilot) and requests edits to the one open document. Context is the selected document plus relevant folder overviews; replies become proposed changes the user can apply, discard, or undo. Conversations stay associated with their document.
- **Search:** document names and contents across folders.

Three-panel layout: expandable folder tree on the left, selected document in the center, document chat panel on the right.

## 2. Locked decisions

1. Documents are ordinary Markdown files inside the selected project. Nothing document-related is hidden in `userData` except per-window UI state (open document, cursor, dirty flags, per-document chat sessions keyed by document path).
2. Every folder, including the documents root, contains exactly one file named `overview.md`. Default root is `<project>/Documents/`.
3. Only `.md` documents are supported in v1. Images and rich formats are deferred.
4. One chat session per open document path; switching files never merges editing context.
5. Chat edits arrive as proposed changes (preview with apply/discard), never silent overwrites. Applied changes can be undone.
6. Unsaved edits are protected when switching documents; external on-disk changes are flagged, never silently overwritten.
7. All IPC goes through the existing typed `handle()` boundary in `src/main/index.ts` and `src/main/preload.cts`; no direct `ipcMain.handle()` calls.
8. The agent-navigation rule (overview first) is enforced through Honeycomb's document-access features and documented for external agents. Tools reading raw files independently follow the same instructions; `overview.md` by itself cannot enforce behavior.

## 3. Current integration points

| Area | Current code | How documents use it |
| --- | --- | --- |
| Projects/folders | `src/service/workspace.ts` | Selected project path and folder |
| Chat providers | `src/providers/*` | Reuse existing Copilot and other chat connections for document editing |
| IPC | `src/shared/contracts.ts`, `src/main/preload.cts`, `src/main/index.ts` `handle()` | Add typed document channels behind the same frame-origin check |
| Renderer views | `src/renderer/index.html`, `src/renderer/app.ts` `showView()` | New Documents tab beside Chats/Workflows; keep existing views unchanged |
| Persistence | `src/service/chat-profiles.ts` | Mirror atomic JSON writes for any UI-state store |
| Diff review | Chats diff viewer | Reuse for previewing proposed document changes |
| Tests | `test/*.test.mjs` | Add pure, service, IPC-shape, and renderer-logic coverage |

## 4. Data model and file layout

Documents root per project (default): `<project>/Documents/`. Everything under it is ordinary files:

```
<project>/
  Documents/
    overview.md
    requirements/
      overview.md
      functional.md
      non-functional.md
    architecture/
      overview.md
      system-design.md
  .honeycomb/   (existing; untouched by documents)
```

Types (in `src/shared/contracts.ts`):

```ts
export type DocumentNodeType = "folder" | "document";

export interface DocumentFolder {
  type: "folder";
  name: string;
  path: string; // absolute
  children: DocumentNode[];
}

export interface DocumentFile {
  type: "document";
  name: string; // *.md
  path: string;
  size: number;
  mtimeMs: number;
}

export type DocumentNode = DocumentFolder | DocumentFile;

export interface DocumentContent {
  path: string;
  value: string;
  mtimeMs: number;
  dirty: boolean;
}

export interface ProposedDocumentChange {
  changeId: string;
  documentPath: string;
  baseValue: string;
  proposedValue: string;
  diff?: string;
  at: string; // ISO timestamp
}
```

## 5. Folder overviews

- `overview.md` exists in every folder including the documents root.
- Content: a purpose paragraph plus a sorted listing of immediate documents and subfolders, each with a relative link (`./name.md`, `./subfolder/`) and a short description.
- Created automatically when a folder is created.
- On create, rename, move, or delete of any item, regenerate the listings and links in the affected folder's overview (and the target folder's overview on moves). Preserve user-written descriptions by keying them to item names, so a renamed item keeps its description when possible.
- Users may edit overviews manually or through document chat.
- Missing overview: offer a clear "Restore overview" action rather than silently rewriting user text. Stale overview (disk listing no longer matches the links): offer to refresh the listing while preserving descriptions.

## 6. Agent navigation rule

Whenever an agent enters a folder to inspect its contents, it reads that folder's `overview.md` first, before opening any other document there. The same rule applies recursively when entering any subfolder. Overviews are used to choose relevant documents instead of loading the entire collection.

Enforcement: Honeycomb's document-access features make the overview the entry point for folder inspection and expose a read-overview operation that agent tooling must call first. Equivalent instructions are provided to external agents and to any tool accessing raw files independently: read the folder's `overview.md` before other documents in that folder. The filename alone cannot enforce behavior.

## 7. Manual editing

- Open any Markdown document (including an overview) in the center panel: editable source plus a readable Markdown preview (side-by-side or toggleable).
- Per-document dirty state (`unsaved`, `saving`, `saved`). Switching documents with unsaved edits is blocked or prompted; edits are never discarded silently.
- Save writes to the actual project file via atomic write (`.tmp` then rename) and persists across Honeycomb restarts because the files live in the project.
- On read, compare `mtimeMs`/`size` with disk; if the file changed externally, flag "changed on disk" and offer reload/keep/cancel instead of silently overwriting either version.
- Write operations accept an optional `expectMtimeMs` and reject when the file has changed since it was read.

## 8. Document chat

- Right-side panel: provider select backed by Honeycomb's existing chat connections (Microsoft Copilot and other supported providers). This is document-by-document chat editing, separate from Chats and Codex coding sessions.
- Context sent to the provider: the selected document (clearly identified by name and path), its full text bounded, plus relevant folder overviews (the document's folder and ancestors). Other documents are included only when explicitly selected by the user.
- Provider replies are turned into proposed document changes (full replacement or bounded range edit) shown as a diff preview with Apply / Discard.
- Conversations are keyed by document path, so switching files does not mix editing context; sessions are preserved per document.
- Preserve any existing connector handoff behavior when a provider requires it.

## 9. Search

From the Documents tab, search document names and contents across all folders. Results show document name, folder path, and a snippet; selecting a result opens the document in the center panel.

## 10. Files to add

| File | Responsibility |
| --- | --- |
| `src/shared/documents.ts` | Pure helpers: document-node tree building, path safety, overview parse/generation, relative links, change validation. Importable by main and renderer. |
| `src/service/document-store.ts` | Project-local file CRUD: list tree, read/write/rename/move/delete `.md` documents, atomic writes, mtime guards, overview lifecycle (`ensureOverview`, `refreshOverview`, `overviewStale`). |
| `src/service/document-chat.ts` | Per-document chat sessions, provider selection, context packet builder, proposed-change creation, apply/discard/undo history per document. |
| `src/renderer/documents-view.ts` | Renderer UI helpers: folder tree, editor state, dirty flags, preview, search results, chat-panel state. Kept out of `app.ts` where practical. |
| `test/document-store.test.mjs` | Tree CRUD, overview generation/staleness, unsafe ids and path traversal, malformed files, external-change guard. |
| `test/document-chat.test.mjs` | Session scoping by document path, context bounds, proposed changes, apply/discard/undo. |

Types and IPC channels go in `src/shared/contracts.ts`, not in `src/shared/documents.ts`.

## 11. Contracts to add

In `src/shared/contracts.ts`:

```ts
export interface SearchResult {
  path: string;
  name: string;
  snippet: string;
}

export interface DocumentChatTurn {
  role: "user" | "provider";
  text: string;
  at: string;
}
```

IPC calls:

```ts
"documents-list-tree": (projectPath: string) => DocumentNode[];
"documents-read-overview": (request: { projectPath: string; folderPath: string }) => DocumentContent;
"documents-read": (request: { projectPath: string; path: string }) => DocumentContent;
"documents-write": (request: { projectPath: string; path: string; value: string; expectMtimeMs?: number }) => DocumentContent;
"documents-create-folder": (request: { projectPath: string; parentPath: string; name: string }) => DocumentFolder;
"documents-create-document": (request: { projectPath: string; parentPath: string; name: string }) => DocumentFile;
"documents-rename": (request: { projectPath: string; path: string; newName: string }) => DocumentNode;
"documents-move": (request: { projectPath: string; path: string; targetParentPath: string }) => DocumentNode;
"documents-delete": (request: { projectPath: string; path: string }) => void;
"documents-refresh-overview": (request: { projectPath: string; folderPath: string }) => DocumentContent;
"documents-search": (request: { projectPath: string; query: string }) => SearchResult[];
"document-chat-send": (request: { projectPath: string; documentPath: string; providerId: string; message: string }) => { text: string; proposedChange?: ProposedDocumentChange };
"document-chat-apply": (request: { projectPath: string; documentPath: string; changeId: string }) => DocumentContent;
"document-chat-discard": (request: { projectPath: string; documentPath: string; changeId: string }) => void;
"document-chat-undo": (request: { projectPath: string; documentPath: string }) => DocumentContent;
"document-chat-history": (request: { projectPath: string; documentPath: string }) => DocumentChatTurn[];
```

Add a push channel `honeycomb:document-changed` (external modification or applied change) and preload method `onDocumentChanged(callback): () => void`. All handlers pass through the existing `handle()` frame-origin check. Validate `projectPath` against `folder.path` for all operations.

## 12. document-store behavior

`createDocumentStore(projectPath)`:

- documents root: `<project>/Documents`; reject names containing `..`, absolute paths, and reserved names; reject escapes outside the project.
- List the tree recursively; only `.md` files count as documents in v1; other file types are ignored.
- Read returns `value`, `size`, `mtimeMs`; callers use `mtimeMs` for the external-change guard.
- Write uses `${path}.md.tmp` then rename; rejects when `expectMtimeMs` is provided and the disk file differs.
- `ensureOverview(folder)`: creates `overview.md` with a purpose placeholder and the immediate listing when missing.
- `refreshOverview(folder)`: regenerates links/descriptions for current disk contents, preserving existing user-written descriptions keyed by item name.
- `overviewStale(folder)`: compares the on-disk listing against the links in `overview.md`.

## 13. document-chat behavior

`createDocumentChat({ projectPath, documentPath, providerId, onProposedChange })`:

- Context packet labels the document being edited (`name`, `path`), bounds the document text (cap ~32,000 chars with a truncation notice), includes ancestor folder overviews bounded, and includes other documents only when explicitly selected.
- Provider output is treated as untrusted context; the packet always ends with the user's edit request.
- Provider replies are converted into a `ProposedDocumentChange` with a diff preview. The user applies, discards, or leaves it pending.
- Applied changes push to a per-document history stack; `document-chat-undo` restores the previous content.
- Sessions are keyed by `documentPath`; switching documents preserves sessions without merging context.

## 14. Renderer

Documents tab in `src/renderer/index.html` and `src/renderer/app.ts`:

- Left panel: expandable folder tree (folders and `.md` documents), with new-folder/new-document/rename/move/delete actions and a restore-overview offer when an overview is missing or stale.
- Center panel: Markdown source editor plus preview toggle, save button with `Saving / Saved / Unsaved` state, dirty-warning when switching, and external-change flag with reload/keep/cancel.
- Right panel: provider select, conversation transcript for the open document, Apply/Discard/Undo for proposed changes.
- Toolbar: search across document names and contents; results open the selected document.
- Chats, Workflows, and Solo views remain unchanged.

## 15. Verification

Run after implementation:

```powershell
npm run typecheck
npm test
```

Expected new tests:

- tree lists nested folders and `.md` documents only; non-`.md` files ignored in v1
- overview generated on folder creation; links and relative paths correct
- refresh preserves user-written descriptions; stale detection works
- store rejects `../`, absolute paths, and escapes outside the project
- write rejects when `expectMtimeMs` mismatches (external change)
- chat sessions keyed by document path; switching files preserves separate context
- proposed change apply, discard, and undo per document
- search matches names and contents across folders
- all document IPC goes through the typed `handle()` boundary

Manual smoke:

1. Open a project, open the Documents tab, create nested folders; verify `overview.md` is created in each.
2. Rename, move, and delete items; verify affected overviews stay current and user descriptions are preserved.
3. Open a document, edit it, switch away with unsaved edits → protected; save → persists after reload; modify the file externally → flagged instead of overwritten.
4. Open the chat panel, pick a provider, request an edit → proposed diff preview; apply, then undo; discard another proposal.
5. Search finds a document by name and by content across folders.
6. Delete an overview (or remove an item) → "Restore overview" / "Refresh overview" offered clearly.

## 16. Done criteria

v1 is done when a user can organize nested sections, navigate through folder overviews, manually edit and save Markdown with dirty-state and external-change protection, search across documents, and use a supported chat connection to propose, apply, discard, and undo changes to one document at a time. Agents using Honeycomb's document access read the relevant folder `overview.md` before its other documents, and equivalent instructions are provided for external agents and raw-file tools.
