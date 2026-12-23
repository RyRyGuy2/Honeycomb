import { useEffect, useRef, useState } from "react";
import type { DocumentNode, ProposedDocumentChange, SearchResult } from "../../shared/contracts.js";
import { parentFolderPath } from "../../shared/documents.js";
import { renderMarkdown } from "../markdown.js";
import { appSignal } from "../state.js";
import { workspace } from "../workspace.js";
import {
  applyChange, chooseProvider, deleteItem, discardChange, editDocument, fileName, finishMove, finishName, hideSearchResults, moveItem,
  newDocument, newFolder, openDocument, openFolder, refreshDocuments, renameItem, saveDocument, searchFor, sendChat, toggleFolder,
  togglePreview, undoChange, useDocuments,
} from "./store.js";

function TreeNode({ node }: { node: DocumentNode }) {
  const { collapsedFolders, selectedNode } = useDocuments();
  const folder = node.type === "folder" ? node : undefined;
  const collapsed = collapsedFolders.has(node.path);
  const selected = selectedNode?.path.toLowerCase() === node.path.toLowerCase();
  return (
    <div className="document-tree-node" role="treeitem" aria-expanded={folder ? !collapsed : undefined}>
      <div className="document-tree-row">
        {folder ? (
          <button type="button" className="document-tree-toggle" aria-label={`${collapsed ? "Expand" : "Collapse"} ${node.name}`}
            aria-expanded={!collapsed} onClick={() => toggleFolder(node.path)}>
            {collapsed ? "▸" : "▾"}
          </button>
        ) : <span className="document-tree-spacer" />}
        <button type="button" className={`document-tree-label${selected ? " selected" : ""}`} data-path={node.path} title={node.name}
          aria-current={selected || undefined} onClick={() => void (folder ? openFolder(folder) : openDocument(node.path))}>
          <span className="document-tree-name">{node.name}</span>
          {folder?.overviewMissing ? <span className="document-tree-badge">overview missing</span>
            : folder?.overviewStale ? <span className="document-tree-badge">overview stale</span> : null}
        </button>
      </div>
      {folder && (
        <div className="document-tree-children" hidden={collapsed}>
          {folder.children.map((child) => <TreeNode key={child.path} node={child} />)}
        </div>
      )}
    </div>
  );
}

function TreePanel() {
  const { projectPath, loadedProject, tree, selectedNode, treeStatus } = useDocuments();
  const canCreate = Boolean(projectPath) && tree.length > 0;
  const status = treeStatus || (!loadedProject ? "Open a project in Chats to work with documents."
    : tree.length ? "" : "No documents yet. Use + Folder or + Document to start.");
  return (
    <aside className="document-tree-panel" aria-labelledby="documents-tree-title">
      <div className="document-panel-header">
        <h2 id="documents-tree-title" tabIndex={-1}>Documents</h2>
        <button type="button" id="documents-refresh-tree" className="button button-small" onClick={refreshDocuments}>Refresh</button>
      </div>
      <div className="document-tree-actions">
        <button type="button" id="documents-new-folder" className="button button-small" disabled={!canCreate} onClick={() => void newFolder()}>+ Folder</button>
        <button type="button" id="documents-new-document" className="button button-small" disabled={!canCreate} onClick={() => void newDocument()}>+ Document</button>
        <button type="button" id="documents-rename" className="button button-small" disabled={!selectedNode} onClick={() => void renameItem()}>Rename</button>
        <button type="button" id="documents-move" className="button button-small" disabled={!selectedNode} onClick={() => void moveItem()}>Move</button>
        <button type="button" id="documents-delete" className="button button-small" disabled={!selectedNode} onClick={() => void deleteItem()}>Delete</button>
      </div>
      <div id="document-tree" className="document-tree" role="tree" aria-label="Document folders and documents">
        {loadedProject && tree.map((node) => <TreeNode key={node.path} node={node} />)}
      </div>
      <p id="documents-tree-status" className="connector-note" role="status">{status}</p>
    </aside>
  );
}

function SearchHit({ hit }: { hit: SearchResult }) {
  return (
    <button type="button" className="document-search-result" onClick={() => { hideSearchResults(); void openDocument(hit.path); }}>
      <span className="document-search-name">{hit.name}</span>
      <span className="document-search-folder">{parentFolderPath(hit.path)}</span>
      {hit.snippet && <span className="document-search-snippet">{hit.snippet}</span>}
    </button>
  );
}

function EditorPanel() {
  const { openDoc, activeFolder, previewOn, banner, searchResults } = useDocuments();
  const saved = !openDoc || openDoc.value === openDoc.savedValue;
  const preview = Boolean(openDoc && previewOn);
  return (
    <section className="document-editor-panel" aria-labelledby="document-editor-title">
      <div className="document-toolbar">
        <h2 id="document-editor-title">{openDoc ? fileName(openDoc.path) : activeFolder?.name ?? "No document open"}</h2>
        <span id="document-save-state" className="document-save-state" role="status">
          {!openDoc ? "No document" : openDoc.saving ? "Saving…" : saved ? "Saved" : "Unsaved"}
        </span>
        <button type="button" id="document-save" className="button button-small button-primary" disabled={saved || openDoc?.saving}
          onClick={() => void saveDocument()}>Save</button>
        <button type="button" id="document-preview-toggle" className="button button-small" aria-pressed={preview} disabled={!openDoc}
          onClick={togglePreview}>{preview ? "Source" : "Preview"}</button>
        <label className="visually-hidden" htmlFor="documents-search">Search documents</label>
        <input id="documents-search" className="connector-input document-search-input" type="search" maxLength={200}
          placeholder="Search documents" autoComplete="off" onChange={(event) => searchFor(event.target.value)} />
      </div>
      <p id="document-path" className="connector-note">{openDoc?.path ?? activeFolder?.path ?? ""}</p>
      <div id="document-banner" className="document-banner" hidden={!banner}>
        {banner && <span className="document-banner-text">{banner.message}</span>}
        {banner?.actions.map(({ label, primary, run }) => (
          <button key={label} type="button" className={`button button-small${primary ? " button-primary" : ""}`} onClick={run}>{label}</button>
        ))}
      </div>
      <div id="document-search-results" className="document-search-results" hidden={!searchResults}>
        {searchResults && !searchResults.hits.length && (
          <p className="connector-note">{searchResults.error ?? "No documents match this search."}</p>
        )}
        {searchResults?.hits.map((hit, index) => <SearchHit key={`${hit.path}:${index}`} hit={hit} />)}
      </div>
      <div className="document-editor-body">
        <textarea id="document-editor" className="document-editor" aria-label="Markdown source" spellCheck={false}
          hidden={!openDoc || preview} value={openDoc?.value ?? ""} onChange={(event) => editDocument(event.target.value)}
          onKeyDown={(event) => {
            if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
            event.preventDefault();
            void saveDocument();
          }} />
        <div id="document-preview" className="markdown document-preview" hidden={!preview}
          dangerouslySetInnerHTML={{ __html: openDoc && preview ? renderMarkdown(openDoc.value) : "" }} />
      </div>
    </section>
  );
}

function Change({ change, busy }: { change: ProposedDocumentChange; busy: boolean }) {
  return (
    <article className="document-change">
      <h3>{`Proposed change · ${fileName(change.documentPath)}`}</h3>
      <pre className="diff-patch document-change-diff" tabIndex={0}>{change.diff ?? "(No diff preview available.)"}</pre>
      <div className="workflow-actions">
        <button type="button" className="button button-small button-primary" disabled={busy} onClick={() => void applyChange(change.changeId)}>Apply</button>
        <button type="button" className="button button-small" disabled={busy} onClick={() => void discardChange(change.changeId)}>Discard</button>
      </div>
    </article>
  );
}

function ChatPanel() {
  const { openDoc, profiles, selectedProvider, chatTurns, pendingChanges, chatBusy, chatStatus } = useDocuments();
  const provider = useRef<HTMLSelectElement>(null);
  const message = useRef<HTMLTextAreaElement>(null);
  const idle = Boolean(openDoc) && !chatBusy;
  return (
    <aside className="document-chat-panel" aria-labelledby="document-chat-title">
      <h2 id="document-chat-title">Document chat</h2>
      <label className="model-field" htmlFor="document-chat-provider">
        Chat connection{" "}
        <select id="document-chat-provider" ref={provider} className="connector-input" disabled={!idle || !profiles.length}
          value={selectedProvider} onChange={(event) => chooseProvider(event.target.value)}>
          <option value="">{profiles.length ? "Choose a chat connection" : "No saved chat connections"}</option>
          {profiles.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {`${profile.name} · ${profile.model || profile.manualModel || "no model selected"}`}
            </option>
          ))}
        </select>
      </label>
      <p id="document-chat-note" className="connector-note">
        {profiles.length ? "Uses your saved chat connections. The provider sees the open document and its folder overviews."
          : "Add a chat connection in Connectors to use document chat."}
      </p>
      <div id="document-chat-transcript" className="document-chat-transcript" aria-live="polite">
        {!openDoc ? <p className="connector-note">Open a document to ask a chat connection for an edit.</p>
          : !chatTurns.length && (
            <p className="connector-note">Ask for an edit to this document. Proposed changes appear here before they are applied.</p>
          )}
        {openDoc && chatTurns.map((turn, index) => (
          <div key={index} className="document-chat-turn" data-role={turn.role}>
            <span className="document-chat-role">{turn.role === "user" ? "You" : "Provider"}</span>
            <div className="document-chat-text">{turn.text}</div>
          </div>
        ))}
      </div>
      <div id="document-chat-proposal" className="document-chat-proposal" hidden={!openDoc || !pendingChanges.length}>
        {openDoc && pendingChanges.map((change) => <Change key={change.changeId} change={change} busy={chatBusy} />)}
      </div>
      <form id="document-chat-form" onSubmit={(event) => {
        event.preventDefault();
        if (message.current && provider.current) void sendChat(message.current, provider.current);
      }}>
        <label className="visually-hidden" htmlFor="document-chat-message">Message for the document chat</label>
        <textarea id="document-chat-message" ref={message} className="workflow-input" rows={3} maxLength={4000}
          placeholder="Ask for an edit to this document…" disabled={!idle} />
        <div className="workflow-actions">
          <button type="submit" id="document-chat-send" className="button button-primary" disabled={!idle || !selectedProvider}>Send</button>
          <button type="button" id="document-chat-undo" className="button" disabled={!idle} onClick={() => void undoChange()}>Undo last apply</button>
        </div>
        <p id="document-chat-status" className="chat-status" role="status">{chatStatus}</p>
      </form>
    </aside>
  );
}

function NameDialog() {
  const { namePrompt } = useDocuments();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!namePrompt) return dialog.current?.close();
    setStatus("");
    if (input.current) input.current.value = namePrompt.initial;
    dialog.current?.showModal();
    input.current?.focus();
    input.current?.select();
  }, [namePrompt]);
  function confirm() {
    const value = input.current?.value.trim();
    if (value) return finishName(value);
    setStatus("Enter a name.");
    input.current?.focus();
  }
  return (
    <dialog id="document-name-dialog" ref={dialog} className="apply-dialog document-dialog" aria-labelledby="document-dialog-title"
      onCancel={(event) => { event.preventDefault(); finishName(); }}>
      <h2 id="document-dialog-title">{namePrompt?.title ?? "New folder"}</h2>
      <label className="model-field" htmlFor="document-dialog-input">
        <span id="document-dialog-label">{namePrompt?.label ?? "Name"}</span>{" "}
        <input id="document-dialog-input" ref={input} className="connector-input" maxLength={100} required autoComplete="off"
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); confirm(); } }} />
      </label>
      <p id="document-dialog-status" className="diff-note" role="status">{status}</p>
      <div className="workflow-actions">
        <button type="button" id="document-dialog-cancel" className="button" onClick={() => finishName()}>Cancel</button>
        <button type="button" id="document-dialog-confirm" className="button button-primary" onClick={confirm}>{namePrompt?.confirm ?? "Create"}</button>
      </div>
    </dialog>
  );
}

function MoveDialog() {
  const { movePrompt } = useDocuments();
  const dialog = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState("");
  useEffect(() => {
    if (!movePrompt) return dialog.current?.close();
    setTarget(movePrompt.target);
    dialog.current?.showModal();
  }, [movePrompt]);
  return (
    <dialog id="document-move-dialog" ref={dialog} className="apply-dialog document-dialog" aria-labelledby="document-move-title"
      onCancel={(event) => { event.preventDefault(); finishMove(); }}>
      <h2 id="document-move-title">{movePrompt?.title ?? "Move item"}</h2>
      <label className="model-field" htmlFor="document-move-target">
        Destination folder{" "}
        <select id="document-move-target" className="connector-input" value={target} onChange={(event) => setTarget(event.target.value)}>
          {movePrompt?.folders.map(({ folder, depth }) => (
            <option key={folder.path} value={folder.path}>{`${"— ".repeat(depth)}${folder.name}`}</option>
          ))}
        </select>
      </label>
      <p id="document-move-status" className="diff-note" role="status" />
      <div className="workflow-actions">
        <button type="button" id="document-move-cancel" className="button" onClick={() => finishMove()}>Cancel</button>
        <button type="button" id="document-move-confirm" className="button button-primary" onClick={() => finishMove(target || undefined)}>Move</button>
      </div>
    </dialog>
  );
}

export function DocumentsView() {
  appSignal.use();
  return (
    <main id="documents" className="documents-workspace" aria-label="Documents" hidden={workspace.view !== "documents"}>
      <TreePanel />
      <EditorPanel />
      <ChatPanel />
    </main>
  );
}

export function DocumentDialogs() {
  return <><NameDialog /><MoveDialog /></>;
}
