import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { createGoogleSignIn, parseGoogleClient, readIdToken } from "../dist/service/google-sign-in.js";

const client = { id: "123-abc.apps.googleusercontent.com", secret: "made-up" };
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "one", alg: "RS256" }] };
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
function idToken(claims = {}, header = {}, key = privateKey) {
  const text = `${encode({ alg: "RS256", kid: "one", ...header })}.${encode({
    iss: "https://accounts.google.com", aud: client.id, exp: Date.now() / 1000 + 3600, sub: "42", email: "ann@example.com", name: "Ann", ...claims,
  })}`;
  return `${text}.${sign("RSA-SHA256", Buffer.from(text), key).toString("base64url")}`;
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

/** Plays Google: `visit` is what the browser does with the sign-in address. */
function signIn(visit, { token = {}, answer, ...options } = {}) {
  let query, sent;
  const google = createGoogleSignIn({
    client, ...options,
    openBrowser: async (url) => {
      assert.ok(url.startsWith("https://accounts.google.com/o/oauth2/v2/auth?"));
      query = new URL(url).searchParams;
      void visit(query, google);
    },
    fetch: async (url, init) => {
      if (url === "https://www.googleapis.com/oauth2/v3/certs") return json(keys);
      assert.equal(url, "https://oauth2.googleapis.com/token");
      sent = init.body;
      return answer?.() ?? json({ id_token: idToken({ nonce: query.get("nonce"), ...token }), access_token: "unused" });
    },
  });
  return { done: google.start(), sent: () => sent, query: () => query };
}
const back = (query, values) => fetch(`${query.get("redirect_uri")}/?${new URLSearchParams({ state: query.get("state"), ...values })}`);

test("signs in with PKCE and returns only the name, email and ID", async () => {
  let page;
  const attempt = signIn(async (query) => { page = back(query, { code: "the-code" }); });
  assert.deepEqual(await attempt.done, { subject: "42", email: "ann@example.com", name: "Ann" });
  assert.match(await (await page).text(), /signed in/);
  const query = attempt.query(), sent = attempt.sent();
  assert.equal(query.get("scope"), "openid email profile");
  assert.match(query.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(createHash("sha256").update(sent.get("code_verifier")).digest("base64url"), query.get("code_challenge"));
  assert.equal(sent.get("code"), "the-code");
  await assert.rejects(back(query, { code: "again" }));
});

test("a page that does not know the state can neither finish nor end a sign-in", async () => {
  const attempt = signIn(async (query) => {
    assert.equal((await back(query, { code: "evil", state: "guess" })).status, 404);
    assert.equal((await back(query, { error: "access_denied", state: "" })).status, 404);
    const { port } = new URL(query.get("redirect_uri"));
    const status = await new Promise((resolve) => http.get({ host: "127.0.0.1", port, path: `/?state=${query.get("state")}&code=x`, headers: { Host: "evil.example" } }, (response) => { response.resume(); resolve(response.statusCode); }));
    assert.equal(status, 404);
    await back(query, { code: "good" });
  });
  assert.equal((await attempt.done).subject, "42");
  assert.equal(attempt.sent().get("code"), "good");
});

test("cancelling in the browser or the app ends quietly, and waiting has a limit", async () => {
  assert.equal(await signIn((query) => back(query, { error: "access_denied" })).done, undefined);
  assert.equal(await signIn(async (_query, google) => google.cancel()).done, undefined);
  await assert.rejects(signIn(async () => {}, { timeLimit: 20 }).done, /too long/);
});

test("rejects tokens that are forged, expired or meant for something else", async () => {
  const visit = (query) => back(query, { code: "x" });
  for (const token of [{ nonce: "other" }, { aud: "other" }, { iss: "https://evil.example" }, { sub: "" }]) {
    await assert.rejects(signIn(visit, { token }).done, /did not finish/, JSON.stringify(token));
  }
  await assert.rejects(signIn(visit, { token: { exp: 1 } }).done, /clock/);
  const options = { clientId: client.id, nonce: "n", keys, now: Date.now() };
  assert.equal(readIdToken(idToken({ nonce: "n" }), options).name, "Ann");
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  assert.throws(() => readIdToken(idToken({ nonce: "n" }, {}, other), options));
  assert.throws(() => readIdToken(idToken({ nonce: "n" }, { alg: "none" }), options));
  assert.throws(() => readIdToken(idToken({ nonce: "n" }, { kid: "two" }), options));
});

test("explains a wrong client and a lost connection", async () => {
  const visit = (query) => back(query, { code: "x" });
  await assert.rejects(signIn(visit, { answer: () => json({ error: "invalid_client" }, 401) }).done, /set up again/);
  await assert.rejects(signIn(visit, { answer: () => { throw new TypeError("offline"); } }).done, /Could not reach Google/);
  assert.deepEqual(parseGoogleClient({ installed: { client_id: client.id, client_secret: "s" } }), { id: client.id, secret: "s" });
  assert.throws(() => parseGoogleClient({ web: { client_id: client.id } }), /website/);
  assert.throws(() => parseGoogleClient({ installed: { client_id: "nope" } }), /not a Google/);
});
