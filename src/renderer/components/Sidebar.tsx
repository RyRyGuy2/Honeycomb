import { useEffect, useRef, useState } from "react";
import { about, aboutSignal } from "../about.js";
import { isNavigationBlocked } from "../composer.js";
import { layout, layoutSignal, toggleSidebar } from "../layout.js";
import { appSignal } from "../state.js";
import { newChat, showView, switchMode, workspace } from "../workspace.js";
import { ChatLists } from "./ChatSidebar.js";
import { ConnectorsSidebar } from "./ConnectorsView.js";
import { Icon } from "./Icon.js";
import { WorkflowsSidebar } from "./WorkflowsView.js";

const MODES = [
  ["code", "Code", "Work on a project folder"],
  ["chat", "Chat", "Ask questions without a project"],
] as const;

function ModeMenu() {
  const menu = useRef<HTMLDetailsElement>(null);
  const blocked = isNavigationBlocked();
  return (
    <details ref={menu} className="mode-menu">
      <summary aria-label={`Honeycomb, ${workspace.mode === "code" ? "Code" : "Chat"} mode. Change mode`}>
        <img src="./honeycomb-logo.svg" alt="" width={22} height={22} />
        <span>Honeycomb</span>
        <span className="mode-name">{workspace.mode === "code" ? "Code" : "Chat"}</span>
        <Icon name="chevron" />
      </summary>
      <div className="mode-menu-panel" role="group" aria-label="Workspace mode">
        {MODES.map(([mode, label, detail]) => (
          <button key={mode} type="button" data-mode={mode} aria-pressed={workspace.mode === mode} disabled={blocked}
            onClick={() => {
              if (menu.current) menu.current.open = false;
              showView("chats");
              void switchMode(mode);
            }}>
            <strong>{label}</strong>
            <small>{detail}</small>
          </button>
        ))}
      </div>
    </details>
  );
}

export function Sidebar() {
  appSignal.use();
  layoutSignal.use();
  aboutSignal.use();
  const [query, setQuery] = useState<string>();
  const search = useRef<HTMLInputElement>(null);
  const searching = query !== undefined;
  useEffect(() => { if (searching) search.current?.focus(); }, [searching]);
  const { view, chatId, workflowRunId } = workspace;
  const { collapsed } = layout;
  const user = about.info?.account.user;
  const toggleLabel = collapsed ? "Open sidebar" : "Close sidebar";
  return (
    <>
      <div className="sidebar" id="sidebar">
        <div className="sidebar-top">
          {!collapsed && <ModeMenu />}
          {!collapsed && (
            <button type="button" id="search-chats" className="icon-button" title="Search chats" aria-label="Search chats" aria-expanded={searching}
              onClick={() => setQuery(searching ? undefined : "")}><Icon name="search" /></button>
          )}
          <button type="button" id="toggle-sidebar" className="icon-button" title={toggleLabel} aria-label={toggleLabel} aria-controls="sidebar"
            aria-expanded={!collapsed} onClick={() => { setQuery(undefined); toggleSidebar(); }}><Icon name="sidebar" /></button>
        </div>
        <nav className="navigation" aria-label="Chats">
          <button type="button" id="new-task" className="nav-item" title={collapsed ? "New chat" : undefined} aria-label="New chat"
            aria-current={view === "chats" && !chatId && !workflowRunId ? "page" : undefined} disabled={isNavigationBlocked()}
            onClick={() => { showView("chats"); newChat(); }}>
            <Icon name="compose" />
            <span className="nav-label">New chat</span>
          </button>
        </nav>
        {!collapsed && searching && (
          <input ref={search} id="chat-search" className="sidebar-search" type="search" aria-label="Search chats" placeholder="Search chats"
            value={query} onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              setQuery(undefined);
              document.getElementById("search-chats")?.focus();
            }} />
        )}
        {collapsed ? <div className="sidebar-scroll" /> : <ChatLists query={query?.trim().toLowerCase() ?? ""} />}
        <button type="button" className="nav-item sidebar-account" data-view="settings" title={collapsed ? "Settings" : undefined} aria-label="Settings"
          aria-controls="settings" aria-current={view === "settings" ? "page" : undefined} onClick={() => showView("settings")}>
          <span className="account-mark">{user ? [...user.name][0]?.toUpperCase() : <Icon name="settings" />}</span>
          <span className="nav-label">
            {user?.name ?? "Settings"}
            <small>{user ? "Settings" : about.info ? `Version ${about.info.version}${about.info.profile ? ` · ${about.info.profile}` : ""}` : "On this computer"}</small>
          </span>
        </button>
      </div>
      <div className="view-panel" hidden={view !== "workflows" && view !== "connectors"}>
        <WorkflowsSidebar />
        <ConnectorsSidebar />
      </div>
    </>
  );
}
