import { ChatsView } from "./components/ChatsView.js";
import { ConnectorSetupDialog } from "./components/ConnectorSetupDialog.js";
import { ConnectorsView } from "./components/ConnectorsView.js";
import { FreebuffPanel } from "./components/FreebuffPanel.js";
import { LegalDialog, UpdateNotice } from "./components/AboutSections.js";
import { ApplyDialog, ContinueDialog } from "./components/RunDialogs.js";
import { RuntimeRunDialog } from "./components/RuntimeRunDialog.js";
import { SettingsView } from "./components/SettingsView.js";
import { Sidebar } from "./components/Sidebar.js";
import { SignInDialog } from "./components/SignIn.js";
import { TermsDialog } from "./components/TermsDialog.js";
import { TopBar } from "./components/TopBar.js";
import { UsageView } from "./components/UsageView.js";
import { WorkflowsView } from "./components/WorkflowsView.js";
import { DocumentDialogs, DocumentsView } from "./documents/DocumentsView.js";

export function Shell() {
  return (
    <>
      <Sidebar />
      <TopBar />
      <ChatsView />
      <WorkflowsView />
      <ConnectorsView />
      <UsageView />
      <SettingsView />
      <DocumentsView />
      <DocumentDialogs />
      <ContinueDialog />
      <ApplyDialog />
      <FreebuffPanel />
      <ConnectorSetupDialog />
      <RuntimeRunDialog />
      <SignInDialog />
      <TermsDialog />
      <LegalDialog />
      <UpdateNotice />
    </>
  );
}
