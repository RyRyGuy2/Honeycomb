import { useEffect, useRef } from "react";
import { about, aboutSignal, cancelSignIn, openLegal, signIn, signOut, skipSignIn } from "../about.js";

function GoogleButton({ id }: { id: string }) {
  const waiting = about.busy === "account";
  return (
    <button type="button" id={id} className="google-button" disabled={Boolean(about.busy)} onClick={signIn}>
      <svg viewBox="0 0 48 48" width={18} height={18} aria-hidden="true">
        <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
        <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
        <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
        <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
      </svg>
      {waiting ? "Finish in your browser…" : "Continue with Google"}
    </button>
  );
}

function AccountNotice() {
  const { text, error } = about.notices.account;
  return <p className="chat-status" role="status" data-error={error}>{text}</p>;
}

/** Shown while nobody is signed in, until the user signs in or goes on without an account. */
export function SignInDialog() {
  aboutSignal.use();
  const dialog = useRef<HTMLDialogElement>(null);
  const ask = about.info?.account.ask === true;
  useEffect(() => {
    if (ask) dialog.current?.showModal();
  }, [ask]);
  if (!ask) return null;
  const waiting = about.busy === "account";
  return (
    <dialog id="sign-in-dialog" ref={dialog} className="apply-dialog terms-dialog sign-in-dialog" aria-labelledby="sign-in-title"
      onCancel={(event) => event.preventDefault()} onKeyDown={(event) => { if (event.key === "Escape") event.preventDefault(); }}>
      <img src="./honeycomb-logo.svg" alt="" width={44} height={44} />
      <h2 id="sign-in-title">Sign in to Honeycomb</h2>
      <p>Your chats, projects and settings are kept with your account on this computer.</p>
      <GoogleButton id="google-sign-in" />
      {waiting ? <button type="button" id="cancel-sign-in" className="button" onClick={cancelSignIn}>Cancel</button>
        : <button type="button" id="skip-sign-in" className="button" onClick={skipSignIn}>Continue without an account</button>}
      <AccountNotice />
      <p className="connector-note">
        Honeycomb never sees your Google password. It keeps your name, email and a scrambled account ID on this computer. Read the{" "}
        <button type="button" className="link-button" onClick={() => void openLegal("privacy")}>privacy policy</button>.
      </p>
    </dialog>
  );
}

export function AccountSection() {
  aboutSignal.use();
  const account = about.info?.account;
  return (
    <section className="connector-card smart-settings-card" aria-labelledby="account-settings-title">
      <h2 id="account-settings-title">Account</h2>
      {account?.user ? (
        <>
          <p><strong>{account.user.name}</strong></p>
          {account.user.name !== account.user.email && <p className="connector-note">{account.user.email}</p>}
          <p className="connector-note">Your chats, projects, workflows, settings and API keys on this computer belong to this account. They are not copied to other computers.</p>
          <div className="connector-actions">
            <button type="button" id="sign-out" className="button" disabled={Boolean(about.busy)} onClick={signOut}>Sign out</button>
          </div>
        </>
      ) : account?.available ? (
        <>
          <p className="connector-note">You are using Honeycomb without an account. Sign in to keep your chats, projects and settings separate from anyone else’s on this computer.</p>
          <div className="connector-actions">
            <GoogleButton id="settings-sign-in" />
            {about.busy === "account" && <button type="button" className="button" onClick={cancelSignIn}>Cancel</button>}
          </div>
        </>
      ) : <p className="connector-note">Google sign-in is not set up in this copy of Honeycomb. The steps are in docs/google-sign-in.md.</p>}
      <AccountNotice />
    </section>
  );
}
