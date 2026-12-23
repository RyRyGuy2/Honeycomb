import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import type { JsonWebKey } from "node:crypto";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { asRecord } from "../shared/records.js";
import type { Identity } from "./accounts.js";

const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const KEYS = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const TIME_LIMIT = 5 * 60_000;
const FAILED = "Google sign-in did not finish. Try again.";

export interface GoogleClient { id: string; secret?: string }

/** Reads the file Google Cloud offers for download when a "Desktop app" client is created. */
export function parseGoogleClient(value: unknown): GoogleClient {
  const file = asRecord(value);
  if (file?.web) throw new Error("This Google client is for a website. Create one of the type “Desktop app”.");
  const client = asRecord(file?.installed);
  if (typeof client?.client_id !== "string" || !/^[\w-]+\.apps\.googleusercontent\.com$/.test(client.client_id)) {
    throw new Error("This is not a Google “Desktop app” client file.");
  }
  return { id: client.client_id, ...(typeof client.client_secret === "string" && client.client_secret && { secret: client.client_secret }) };
}

const random = () => randomBytes(32).toString("base64url");

function decode(part: string | undefined) {
  return asRecord(JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")));
}

/** Checks Google's signature and that the token was made for this app and this sign-in. */
export function readIdToken(token: string, options: { clientId: string; nonce: string; keys: unknown; now: number }): Identity {
  const [head, body, signature, extra] = token.split(".");
  const header = decode(head);
  const keys = asRecord(options.keys)?.keys;
  const key = Array.isArray(keys) ? keys.map(asRecord).find((entry) => entry?.kid === header?.kid && entry?.kty === "RSA") : undefined;
  if (header?.alg !== "RS256" || !key || !signature || extra !== undefined ||
      !verify("RSA-SHA256", Buffer.from(`${head}.${body}`), createPublicKey({ key: key as JsonWebKey, format: "jwk" }), Buffer.from(signature, "base64url"))) {
    throw new Error(FAILED);
  }
  const claims = decode(body);
  if (!ISSUERS.includes(claims?.iss as string) || claims?.aud !== options.clientId || claims.nonce !== options.nonce) throw new Error(FAILED);
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= options.now) throw new Error("Google sign-in expired. Check that this computer's clock is right, then try again.");
  if (typeof claims.sub !== "string" || !claims.sub || typeof claims.email !== "string") throw new Error(FAILED);
  const name = typeof claims.name === "string" ? claims.name.trim() : "";
  return { subject: claims.sub, email: claims.email.slice(0, 320), name: (name || claims.email).slice(0, 200) };
}

function respond(response: ServerResponse, status: number, title: string, text: string) {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", Connection: "close",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", "X-Content-Type-Options": "nosniff",
  });
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Honeycomb</title>
<style>body{display:grid;place-content:center;min-height:90vh;background:#0b0e14;color:#e9edf3;font:16px "Segoe UI",system-ui,sans-serif;text-align:center}h1{color:#f7c62f;font-size:24px}</style>
<h1>${title}</h1><p>${text}</p></html>`);
}

/**
 * Signs in through the user's own browser, so Honeycomb never sees a Google password.
 * Only the name, email and account ID are read. The tokens are dropped, because nothing else needs them.
 */
export function createGoogleSignIn(options: {
  client: GoogleClient; openBrowser: (url: string) => Promise<unknown>; fetch?: typeof fetch; now?: () => number; timeLimit?: number;
}) {
  const now = options.now ?? Date.now;
  let active: AbortController | undefined;

  async function request(url: string, body?: URLSearchParams) {
    const load = options.fetch ?? fetch;
    let response;
    try {
      response = await load(url, { ...(body && { method: "POST", body }), redirect: "error", signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      throw new Error("Could not reach Google. Check your connection and try again.", { cause: error });
    }
    const data: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const reason = asRecord(data)?.error;
      throw new Error(reason === "invalid_client" ? "Google does not recognize this copy of Honeycomb. Its Google client needs to be set up again." : FAILED,
        { cause: new Error(`Google answered with status ${response.status}${typeof reason === "string" ? ` (${reason.slice(0, 80)})` : ""}.`) });
    }
    return data;
  }

  async function identify(code: string, redirect: string, verifier: string, nonce: string) {
    const { id, secret } = options.client;
    const token = asRecord(await request(TOKEN, new URLSearchParams({
      client_id: id, ...(secret && { client_secret: secret }), code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirect,
    })))?.id_token;
    if (typeof token !== "string") throw new Error(FAILED);
    return readIdToken(token, { clientId: id, nonce, keys: await request(KEYS), now: now() });
  }

  /** Resolves with nothing when the user cancels. */
  async function start(): Promise<Identity | undefined> {
    active?.abort();
    const attempt = active = new AbortController();
    const state = random(), nonce = random(), verifier = random();
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
      const redirect = `http://${host}`;
      const answered = new Promise<Identity | undefined>((resolve, reject) => {
        let used = false;
        const timer = setTimeout(() => reject(new Error("Google sign-in took too long. Try again.")), options.timeLimit ?? TIME_LIMIT);
        attempt.signal.addEventListener("abort", () => resolve(undefined));
        server.once("close", () => clearTimeout(timer));
        server.on("request", (incoming, response) => {
          const url = new URL(incoming.url ?? "/", redirect);
          // Anything without this sign-in's state did not come from it, and must not end it.
          if (incoming.method !== "GET" || incoming.headers.host !== host || url.pathname !== "/" || url.searchParams.get("state") !== state || used) {
            return respond(response, 404, "Nothing here", "Return to Honeycomb.");
          }
          used = true;
          const code = url.searchParams.get("code");
          if (!code) {
            respond(response, 200, "Sign-in cancelled", "You can close this tab and return to Honeycomb.");
            const denied = url.searchParams.get("error") === "access_denied";
            return denied ? resolve(undefined) : reject(new Error(FAILED));
          }
          identify(code, redirect, verifier, nonce).then((identity) => {
            respond(response, 200, "You're signed in", "You can close this tab and return to Honeycomb.");
            resolve(identity);
          }, (error: unknown) => {
            respond(response, 200, "Sign-in did not finish", "Return to Honeycomb and try again.");
            reject(error);
          });
        });
      });
      answered.catch(() => {});
      const query = new URLSearchParams({
        client_id: options.client.id, redirect_uri: redirect, response_type: "code", scope: "openid email profile", state, nonce,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", prompt: "select_account",
      });
      await options.openBrowser(`${AUTHORIZE}?${query}`);
      return await answered;
    } finally {
      server.close();
      if (active === attempt) active = undefined;
    }
  }

  return { start, cancel: () => active?.abort() };
}
