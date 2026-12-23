import type { SyntheticEvent } from "react";
import { LEGAL_DOCUMENTS, MIN_BACKUP_PASSPHRASE } from "../../shared/app-info.js";
import {
  about, aboutSignal, backUpNow, checkUpdates, closeLegal, copyDiagnostics, disableBackups, editAbout, enableBackups, exportData, openDataFolder, openLegal,
  openReleasePage, reportProblem, restoreBackup, setUpdateChecks,
} from "../about.js";
import { focusFirst } from "../dom.js";
import { Markdown } from "./Feed.js";

function SectionStatus({ section }: { section: keyof typeof about.notices }) {
  const { text, error } = about.notices[section];
  return <p id={`${section}-section-status`} className="chat-status" role="status" data-error={error}>{text}</p>;
}

function Passphrase({ id, label, value, isNew = false, onEdit }: {
  id: string; label: string; value: string; isNew?: boolean; onEdit: (value: string) => void;
}) {
  return (
    <div className="model-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} className="connector-input" type="password" autoComplete="off" maxLength={1000} required
        minLength={isNew ? MIN_BACKUP_PASSPHRASE : undefined} value={value} onChange={(event) => onEdit(event.target.value)} />
    </div>
  );
}

function onSubmit(action: () => void) {
  return (event: SyntheticEvent) => {
    event.preventDefault();
    action();
  };
}

export function DataSection() {
  aboutSignal.use();
  const { backup, busy } = about;
  const locked = Boolean(busy);
  return (
    <section className="connector-card smart-settings-card" aria-labelledby="data-settings-title">
      <h2 id="data-settings-title">Your data</h2>
      <p className="connector-note">
        Honeycomb keeps your chats, workflows and settings on this computer only. Backups are encrypted, so a synced folder or another drive is a safe place for them.
      </p>
      <h3>Daily backup</h3>
      {backup?.enabled ? (
        <>
          <p className="connector-note">
            {`On, in ${backup.folder}. ${backup.lastBackupAt ? `Last backup: ${new Date(backup.lastBackupAt).toLocaleString()}.` : "No backup yet."} The newest 7 are kept.`}
          </p>
          {backup.error && <p className="chat-status" data-error>{`The last backup failed: ${backup.error}`}</p>}
          <div className="connector-actions">
            <button type="button" id="back-up-now" className="button button-primary" disabled={locked} onClick={backUpNow}>Back up now</button>
            <button type="button" id="disable-backups" className="button" disabled={locked} onClick={disableBackups}>Turn off</button>
          </div>
        </>
      ) : (
        <form id="enable-backups-form" onSubmit={onSubmit(enableBackups)}>
          <div className="workflow-field-row">
            <Passphrase id="backup-passphrase" label={`Passphrase (${MIN_BACKUP_PASSPHRASE} characters or more)`} isNew value={about.passphrase}
              onEdit={(passphrase) => editAbout({ passphrase })} />
            <Passphrase id="backup-passphrase-again" label="Repeat passphrase" isNew value={about.repeated} onEdit={(repeated) => editAbout({ repeated })} />
          </div>
          <button type="submit" id="enable-backups" className="button button-primary" disabled={locked}>Choose folder and turn on</button>
        </form>
      )}
      <p className="connector-note">
        Project files, worktrees and connector sign-ins are not included.
      </p>
      <h3>Restore a backup</h3>
      <form id="restore-backup-form" onSubmit={onSubmit(restoreBackup)}>
        <Passphrase id="restore-passphrase" label="The backup’s passphrase" value={about.restorePassphrase}
          onEdit={(restorePassphrase) => editAbout({ restorePassphrase })} />
        <button type="submit" id="restore-backup" className="button" disabled={locked}>Choose backup…</button>
      </form>
      <h3>Export</h3>
      <p className="connector-note">Save a readable copy of everything Honeycomb has stored, without API keys. To erase it all, use Factory reset below.</p>
      <button type="button" id="export-data" className="button" disabled={locked} onClick={exportData}>Export my data…</button>
      <SectionStatus section="data" />
    </section>
  );
}

export function UpdatesSection() {
  aboutSignal.use();
  const { info, busy } = about;
  const updates = info?.updates;
  return (
    <section className="connector-card smart-settings-card" aria-labelledby="updates-settings-title">
      <h2 id="updates-settings-title">Updates</h2>
      <p className="connector-note">
        {`${info ? `Honeycomb ${info.version}${info.profile ? ` · ${info.profile} copy` : ""}.` : ""}${updates?.available ? ` Version ${updates.available.version} is available.` : ""}${
          updates?.checkedAt ? ` Last checked ${new Date(updates.checkedAt).toLocaleString()}.` : ""}`}
      </p>
      <label className="commit-attribution-option">
        <input type="checkbox" id="automatic-updates" checked={updates?.automatic ?? false} disabled={!updates || Boolean(busy)}
          onChange={(event) => setUpdateChecks(event.target.checked)} />
        {" "}Check for updates once a day
      </label>
      <p className="connector-note">A check asks GitHub for the latest version number. Nothing about you or your projects is sent, and nothing installs by itself.</p>
      <div className="connector-actions">
        <button type="button" id="check-updates" className="button" disabled={Boolean(busy)} onClick={checkUpdates}>Check now</button>
        {updates?.available && <button type="button" className="button button-primary" onClick={openReleasePage}>Open download page</button>}
      </div>
      <SectionStatus section="updates" />
    </section>
  );
}

export function HelpSection() {
  aboutSignal.use();
  const locked = Boolean(about.busy);
  return (
    <section className="connector-card smart-settings-card" aria-labelledby="help-settings-title">
      <h2 id="help-settings-title">Help and legal</h2>
      <dl className="help-answers">
        <dt>A connector is missing or signed out</dt>
        <dd>Open Connectors, choose it, then use Quick setup or Sign in. Refresh checks again.</dd>
        <dt>Claude Code says it isn’t signed in</dt>
        <dd>Type <code>/login</code> in a Claude chat, or choose Sign in on its Connectors page.</dd>
        <dt>The Run button stays off</dt>
        <dd>Code needs a project and a connected connector. Chat needs only a connector.</dd>
        <dt>Is it safe to let an agent edit?</dt>
        <dd>Edits happen in a separate Git worktree. Your project changes only after you review and apply them.</dd>
      </dl>
      <p className="connector-note">Errors are logged on this computer and never sent. Reports on GitHub are public, so leave out private code and keys.</p>
      <div className="connector-actions">
        <button type="button" id="copy-diagnostics" className="button" disabled={locked} onClick={copyDiagnostics}>Copy error details</button>
        <button type="button" id="report-problem" className="button" disabled={locked} onClick={reportProblem}>Report a problem</button>
        <button type="button" id="open-data-folder" className="button" disabled={locked} onClick={openDataFolder}>Open data folder</button>
      </div>
      <div className="connector-actions">
        <button type="button" id="open-privacy" className="button" onClick={() => void openLegal("privacy")}>{LEGAL_DOCUMENTS.privacy}</button>
        <button type="button" id="open-terms" className="button" onClick={() => void openLegal("terms")}>{LEGAL_DOCUMENTS.terms}</button>
      </div>
      <SectionStatus section="help" />
    </section>
  );
}

export function LegalDialog() {
  aboutSignal.use();
  const { legal } = about;
  return (
    <dialog id="legal-dialog" className="apply-dialog legal-dialog" aria-label={legal && LEGAL_DOCUMENTS[legal.name]}>
      <div className="legal-text" tabIndex={0}><Markdown file text={legal?.text ?? ""} /></div>
      <div className="workflow-actions">
        <button type="button" id="legal-close" className="button button-primary" ref={focusFirst} onClick={closeLegal}>Close</button>
      </div>
    </dialog>
  );
}

export function UpdateNotice() {
  aboutSignal.use();
  const update = about.info?.updates.available;
  if (!update || (!update.required && about.closedUpdate === update.version)) return null;
  return (
    <aside id="update-notice" className="update-notice" role="status" data-required={update.required}>
      <strong>{update.required ? "Update required" : "Update available"}</strong>
      <p>{update.required ? `This version is no longer supported. Install Honeycomb ${update.version} to stay safe.` : `Honeycomb ${update.version} is ready to download.`}</p>
      <div className="connector-actions">
        <button type="button" className="button button-small button-primary" onClick={openReleasePage}>Open download page</button>
        {!update.required && <button type="button" className="button button-small" onClick={() => editAbout({ closedUpdate: update.version })}>Later</button>}
      </div>
    </aside>
  );
}
