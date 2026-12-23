import { useEffect, useRef, useState } from "react";
import type { SyntheticEvent } from "react";
import { MINIMUM_AGE } from "../../shared/app-info.js";
import { about, aboutSignal, acceptTerms, openLegal } from "../about.js";

/** Asked once, and again when the terms change. The window stays behind it until it is answered. */
export function TermsDialog() {
  aboutSignal.use();
  const dialog = useRef<HTMLDialogElement>(null);
  const [answer, setAnswer] = useState({ age: false, terms: false });
  const [error, setError] = useState("");
  const needed = about.info?.agreed === false && !about.info.account.ask;
  useEffect(() => {
    if (needed) dialog.current?.showModal();
  }, [needed]);
  if (!needed) return null;

  const submit = async (event: SyntheticEvent) => {
    event.preventDefault();
    setError(await acceptTerms());
  };
  return (
    <dialog id="terms-dialog" ref={dialog} className="apply-dialog terms-dialog" aria-labelledby="terms-dialog-title"
      onCancel={(event) => event.preventDefault()} onKeyDown={(event) => { if (event.key === "Escape") event.preventDefault(); }}>
      <h2 id="terms-dialog-title">Before you start</h2>
      <p>
        Honeycomb keeps your chats on this computer. It has no tracking, and it sends your messages only to the connector you choose.
      </p>
      <form onSubmit={(event) => void submit(event)}>
        <label className="commit-attribution-option">
          <input type="checkbox" id="confirm-age" required checked={answer.age} onChange={(event) => setAnswer({ ...answer, age: event.target.checked })} />
          {` I am ${MINIMUM_AGE} or older`}
        </label>
        <label className="commit-attribution-option">
          <input type="checkbox" id="confirm-terms" required checked={answer.terms} onChange={(event) => setAnswer({ ...answer, terms: event.target.checked })} />
          {" I agree to the terms of use and have read the privacy policy"}
        </label>
        <p className="connector-note">
          Read the <button type="button" className="link-button" onClick={() => void openLegal("terms")}>terms of use</button> or{" "}
          <button type="button" className="link-button" onClick={() => void openLegal("privacy")}>privacy policy</button>.
          Your connector’s provider may set a higher age limit.
        </p>
        {error && <p className="chat-status" role="alert" data-error>{error}</p>}
        <div className="workflow-actions">
          <button type="button" id="decline-terms" className="button" onClick={() => window.close()}>Close Honeycomb</button>
          <button type="submit" id="accept-terms" className="button button-primary" disabled={!answer.age || !answer.terms}>Continue</button>
        </div>
      </form>
    </dialog>
  );
}
