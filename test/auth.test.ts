import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { test } from "node:test";
import { SeznamAuth } from "../src/auth.js";
import { loadConfig } from "../src/config.js";

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

test("OAuth: browser, state validation, PKCE, refresh rotation and single-flight refresh", async (t) => {
  const redirectUri = `http://localhost:${await freePort()}/oauth/callback`;
  let authorizationUrl = "";
  let browserCount = 0;
  const tokenBodies: Record<string, string>[] = [];
  const auth = new SeznamAuth({ clientId: "test-client", redirectUri }, {
    openBrowser: async (url) => { authorizationUrl = url; browserCount++; },
    fetch: async (url, options) => {
      if (String(url).endsWith("/user")) {
        assert.equal((options?.headers as Record<string, string>).Authorization, "Bearer access-1");
        return Response.json({ email: "test@seznam.cz" });
      }
      const body = JSON.parse(options?.body as string) as Record<string, string>;
      tokenBodies.push(body);
      return Response.json({ access_token: `access-${tokenBodies.length}`, refresh_token: `refresh-${tokenBodies.length}`, expires_in: tokenBodies.length === 1 ? 30 : 3600, scopes: ["identity", "email"] });
    },
  });
  t.after(() => auth.close());
  const started = await Promise.allSettled([auth.getCredentials(), auth.getCredentials()]);
  assert(started.every((r) => r.status === "rejected"));
  assert.equal(browserCount, 1);
  const url = new URL(authorizationUrl);
  assert.equal(url.searchParams.get("scope"), "identity,email");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  const invalid = await fetch(`${redirectUri}?state=incorrect&code=stolen`);
  assert.equal(invalid.status, 400);
  assert.equal(tokenBodies.length, 0);
  const callback = new URL(redirectUri);
  callback.search = new URLSearchParams({ state: url.searchParams.get("state")!, code: "valid-code" }).toString();
  const success = await fetch(callback);
  assert.equal(success.status, 200);
  assert(!(await success.text()).includes("access-1"));
  const exchange = tokenBodies[0]!;
  assert.equal(exchange.code, "valid-code");
  assert.equal(exchange.redirect_uri, redirectUri);
  assert.equal(exchange.client_secret, undefined);
  assert.equal(createHash("sha256").update(exchange.code_verifier!).digest("base64url"), url.searchParams.get("code_challenge"));
  const refreshed = await Promise.all([auth.getCredentials(), auth.getCredentials()]);
  assert.deepEqual(refreshed, [
    { email: "test@seznam.cz", accessToken: "access-2" },
    { email: "test@seznam.cz", accessToken: "access-2" },
  ]);
  assert.equal(tokenBodies.length, 2);
  assert.deepEqual(tokenBodies[1], { grant_type: "refresh_token", refresh_token: "refresh-1" });
  assert.equal(browserCount, 1);
});

test("OAuth denies missing mailbox scope and allows a fresh login after denial", async (t) => {
  const redirectUri = `http://localhost:${await freePort()}/oauth/callback`;
  let url = "";
  let launches = 0;
  const auth = new SeznamAuth({ clientId: "test", redirectUri }, {
    openBrowser: async (value) => { url = value; launches++; },
    fetch: async () => Response.json({ access_token: "secret", expires_in: 3600, scopes: ["identity"] }),
  });
  t.after(() => auth.close());
  await assert.rejects(auth.getCredentials(), /Authentication required/);
  const state = new URL(url).searchParams.get("state")!;
  assert.equal((await fetch(`${redirectUri}?state=${state}&code=test`)).status, 400);
  await assert.rejects(auth.getCredentials(), /did not grant the email scope/);
  await assert.rejects(auth.getCredentials(), /Authentication required/);
  assert.equal(launches, 2);
});

test("OAuth timeout and browser failure release the callback listener", async (t) => {
  const redirectUri = `http://localhost:${await freePort()}/oauth/callback`;
  const auth = new SeznamAuth({ clientId: "test", redirectUri }, { openBrowser: async () => {}, timeoutMs: 20 });
  t.after(() => auth.close());
  await assert.rejects(auth.getCredentials(), /Authentication required/);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await assert.rejects(auth.getCredentials(), /timed out/);
  await assert.rejects(auth.getCredentials(), /Authentication required/);
  auth.close();
  const failed = new SeznamAuth({ clientId: "test", redirectUri }, { openBrowser: async () => { throw new Error("desktop missing"); } });
  t.after(() => failed.close());
  await assert.rejects(failed.getCredentials(), /Could not start browser login/);
});

test("local configuration rejects non-loopback callbacks and missing client ID", () => {
  assert.throws(() => loadConfig({}), /SEZNAM_CLIENT_ID/);
  for (const uri of ["https://example.com/oauth/callback", "http://127.0.0.1:3210/oauth/callback", "http://localhost:3210/oauth/callback?x=1"]) {
    assert.throws(() => loadConfig({ SEZNAM_CLIENT_ID: "test", SEZNAM_REDIRECT_URI: uri }));
  }
  assert.equal(loadConfig({ SEZNAM_CLIENT_ID: "test" }).sentCopyMode, "append");
  assert.equal(loadConfig({ SEZNAM_CLIENT_ID: "test" }).loginMode, "browser");
  assert.throws(() => loadConfig({ SEZNAM_CLIENT_ID: "test", SEZNAM_LOGIN_MODE: "invalid" }));
});

test("manual login returns a reusable URL without launching browser and completes PKCE callback", async (t) => {
  const redirectUri = `http://localhost:${await freePort()}/oauth/callback`;
  let browserCount = 0;
  let verifier = "";
  const auth = new SeznamAuth({ clientId: "test", redirectUri, loginMode: "manual" }, {
    openBrowser: async () => { browserCount++; },
    fetch: async (url, options) => {
      if (String(url).endsWith("/user")) return Response.json({ email: "test@seznam.cz" });
      verifier = JSON.parse(options?.body as string).code_verifier;
      return Response.json({ access_token: "private-access", refresh_token: "private-refresh", expires_in: 3600, scopes: ["identity", "email"] });
    },
  });
  t.after(() => auth.close());
  async function loginMessage() {
    try { await auth.getCredentials(); assert.fail("Expected login prompt"); }
    catch (error) { assert(error instanceof Error); return error.message; }
  }
  const message = await loginMessage();
  assert.match(message, /ssh -N/);
  const url = new URL(message.match(/https:\/\/login\.seznam\.cz\/\S+/)![0]);
  assert.equal(await loginMessage(), message);
  assert.equal(browserCount, 0);
  const callback = new URL(redirectUri);
  callback.search = new URLSearchParams({ state: url.searchParams.get("state")!, code: "test-code" }).toString();
  assert.equal((await fetch(callback)).status, 200);
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), url.searchParams.get("code_challenge"));
  assert(!message.includes(verifier));
  assert(!message.includes("private-access"));
  assert(!message.includes("private-refresh"));
  assert.deepEqual(await auth.getCredentials(), { email: "test@seznam.cz", accessToken: "private-access" });
});
