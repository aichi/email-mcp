import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { register } from "node:module";
import { test } from "node:test";
import type { Env } from "../hosted/types.js";

test("linked DCR and CIMD clients can reconnect after six months; unused registrations and mailbox grants expire", async (t) => {
  // The provider imports this workerd base class even when using a plain fetch handler.
  const loader = `export function resolve(name, context, next) {
    if (name === 'cloudflare:workers') return {url: 'data:text/javascript,export class WorkerEntrypoint {}', shortCircuit: true};
    return next(name, context);
  }`;
  register(`data:text/javascript,${encodeURIComponent(loader)}`, import.meta.url);
  Object.assign(globalThis, { Cloudflare: { compatibilityFlags: { global_fetch_strictly_public: true } } });
  t.after(() => { Reflect.deleteProperty(globalThis, "Cloudflare"); });
  const { default: worker } = await import("../hosted/index.js");
  const origin = "https://worker.example";
  const redirectUri = "https://client.example/callback";
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const records = new Map<string, { value: string; expiresAt: number }>();
  const kv = {
    async put(key: string, value: string, options?: { expiration?: number; expirationTtl?: number }) {
      const expiresAt = options?.expiration ?? (now / 1000 + (options?.expirationTtl ?? Infinity));
      records.set(key, { value, expiresAt });
    },
    async get(key: string, options?: { type?: string }) {
      const entry = records.get(key);
      if (!entry || entry.expiresAt <= now / 1000) return null;
      return options?.type === "json" ? JSON.parse(entry.value) : entry.value;
    },
    async delete(key: string) { records.delete(key); },
    async list({ prefix }: { prefix: string }) {
      const keys = [...records.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name }));
      return { keys, list_complete: true };
    },
  };
  const email = "tester@example.com";
  const metadataUrl = "https://client.example/oauth/metadata.json";
  const loopbackRedirect = "http://127.0.0.1:49152/callback";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === metadataUrl) return Response.json({ client_id: metadataUrl, client_name: "Published client",
      redirect_uris: [redirectUri, "http://127.0.0.1/callback"], token_endpoint_auth_method: "none" });
    if (url === "https://login.seznam.cz/api/v1/oauth/token") {
      return Response.json({ access_token: "test-token", expires_in: 3600, scopes: ["email"] });
    }
    assert.equal(url, "https://login.seznam.cz/api/v1/user");
    return Response.json({ email, oauth_user_id: "42" });
  });
  const env = { PUBLIC_ORIGIN: origin, ALLOWED_EMAILS: email, OAUTH_KV: kv, SEZNAM_CLIENT_ID: "test",
    MAILBOXES: { idFromName: () => "42", get: () => ({ fetch: async () => Response.json({ connected: true }) }) },
  } as unknown as Env;
  const call = (path: string, init?: RequestInit) => worker.fetch(new Request(origin + path, init), env, {} as ExecutionContext);
  async function registerClient() {
    const response = await call("/register", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: "client_secret_post" }) });
    assert.equal(response.status, 201);
    const { client_id, client_secret } = await response.json() as { client_id: string; client_secret: string };
    return { client_id, client_secret };
  }
  const client = await registerClient();
  const unused = await registerClient();
  const verifier = randomBytes(32).toString("base64url");
  const authorize = (id: string, uri = redirectUri) => call("/authorize?" + new URLSearchParams({ client_id: id,
    redirect_uri: uri, response_type: "code", scope: "mail offline_access", resource: origin,
    state: randomBytes(16).toString("hex"), code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url") }));
  const cookie = (res: Response) => res.headers.getSetCookie().map(s => s.split(";")[0]).join("; ");
  const token = (params: Record<string, string>) => call("/oauth/token", { method: "POST", body: new URLSearchParams(params) });
  async function link(credentials: { client_id: string; client_secret?: string }, uri: string) {
    const consent = await authorize(credentials.client_id, uri);
    assert.equal(consent.status, 200);
    const handle = (await consent.text()).match(/name="handle" value="([^"]+)"/)?.[1];
    assert.ok(handle);
    const approved = await call("/authorize", { method: "POST", headers: { Origin: origin, Cookie: cookie(consent) },
      body: new URLSearchParams({ handle, decision: "approve" }) });
    assert.equal(approved.status, 302);
    const state = new URL(approved.headers.get("Location")!).searchParams.get("state");
    assert.ok(state);
    const callback = await call("/callback?" + new URLSearchParams({ state, code: "test-code" }), { headers: { Cookie: cookie(approved) } });
    assert.equal(callback.status, 302);
    const code = new URL(callback.headers.get("Location")!).searchParams.get("code");
    assert.ok(code);
    const exchanged = await token({ ...credentials, grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: uri });
    assert.equal(exchanged.status, 200);
    return exchanged.json() as Promise<{ access_token: string; refresh_token: string; expires_in: number }>;
  }
  const tokens = await link(client, redirectUri);
  assert.equal(tokens.expires_in, 3600);
  assert.ok(tokens.refresh_token);
  const listTools = () => call("/mcp", { method: "POST", headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }) });
  assert.equal((await listTools()).status, 200);
  env.ALLOWED_EMAILS = "other@example.com";
  assert.equal((await listTools()).status, 403); // Removing a user takes effect even with an unexpired MCP token.
  env.ALLOWED_EMAILS = "";
  assert.equal((await listTools()).status, 403);
  env.ALLOWED_EMAILS = email;
  now += 8 * 86400_000;
  const expired = await token({ ...client, grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal((await expired.json() as { error: string }).error, "invalid_grant");
  const publishedClient = { client_id: metadataUrl };
  assert.ok((await link(publishedClient, redirectUri)).refresh_token);
  now += 365 * 86400_000;
  const reconnect = await authorize(client.client_id);
  assert.equal(reconnect.status, 200);
  const consentHtml = await reconnect.text();
  assert.match(consentHtml, /Continue to Seznam/);
  assert.match(consentHtml, /href="\/consent.css"/);
  assert.match(reconnect.headers.get("Content-Security-Policy")!, /style-src 'self'/);
  assert.ok(reconnect.headers.get("Content-Security-Policy")!.includes("form-action 'self' https://login.seznam.cz https://client.example;"));
  const handle = consentHtml.match(/name="handle" value="([^"]+)"/)?.[1];
  assert.ok(handle);
  const denied = await call("/authorize", { method: "POST", headers: { Origin: origin, Cookie: cookie(reconnect) },
    body: new URLSearchParams({ handle, decision: "deny" }) });
  assert.equal(denied.status, 302);
  const deniedUrl = new URL(denied.headers.get("Location")!);
  assert.equal(deniedUrl.origin + deniedUrl.pathname, redirectUri);
  assert.equal(deniedUrl.searchParams.get("error"), "access_denied");
  assert.equal(await kv.get(`client:${metadataUrl}`), null);
  assert.ok((await link(publishedClient, loopbackRedirect)).refresh_token);
  assert.equal(await kv.get(`client:${metadataUrl}`), null);
  const unlisted = await authorize(metadataUrl, "https://client.example/other");
  assert.equal(unlisted.status, 400);
  assert.equal(unlisted.headers.get("Location"), null);
  const unknown = await authorize(unused.client_id);
  assert.equal(unknown.status, 400);
  assert.match(await unknown.text(), /Unknown OAuth client/);
  const mismatch = await authorize(client.client_id, "https://client.example/other");
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.headers.get("Location"), null);
  assert.match(await mismatch.text(), /Invalid OAuth return URL/);
});
