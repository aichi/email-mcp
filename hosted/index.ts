import { OAuthProvider, AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { token, TokenServiceUnavailable } from "./seznam.js";
import type { Env } from "./types.js";
import type { Session } from "./mailbox-service.js";
import { validConsentPost } from "./consent.js";
import { consentPage, consentPolicy } from "./consent-page.js";
import { VERSION } from "../src/version.js";
export { Mailbox } from "./mailbox.js";

const SCOPE = "mail";
function allowed(env: Env, email: string): boolean {
  return !!email && !!env.ALLOWED_EMAILS?.split(",").some(entry => entry.trim().toLowerCase() === email.toLowerCase());
}

async function authorize(request: Request, env: Env): Promise<Response> {
  const oauth: OAuthHelpers = env.OAUTH_PROVIDER;
  const url = new URL(request.url);
  try {
    if (url.pathname === "/authorize" && request.method === "GET") {
      const auth = await oauth.parseAuthRequest(request as never);
      if (!auth.scope.includes(SCOPE)) return new Response("Request scope=mail", { status: 400 });
      const description = await oauth.describeConsent(auth);
      const consent = await oauth.beginConsent(auth);
      consent.headers.set("Content-Type", "text/html; charset=utf-8");
      consent.headers.set("Content-Security-Policy", consentPolicy(description.redirectUri));
      return new Response(consentPage(description, consent.handle), { headers: consent.headers as never });
    }
    if (url.pathname === "/authorize" && request.method === "POST") {
      const form = await request.formData();
      if (!validConsentPost(request.headers, String(form.get("handle") ?? ""), env.PUBLIC_ORIGIN)) {
        return new Response("The browser could not verify this consent session. Restart the connection from ChatGPT, open the consent page in your regular browser, and allow cookies for this site. No Seznam access was granted.", {
          status: 403, headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request as never, String(form.get("handle")));
        return new Response(null, { status: 302, headers: denied.headers as never });
      }
      const approved = await oauth.approveConsent(request as never, String(form.get("handle")));
      const verifier = randomBytes(32).toString("base64url");
      const upstream = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
      const login = new URL("https://login.seznam.cz/api/v1/oauth/auth");
      login.search = new URLSearchParams({ client_id: env.SEZNAM_CLIENT_ID, redirect_uri: `${env.PUBLIC_ORIGIN}/callback`,
        response_type: "code", scope: "identity,email", state: upstream.state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }).toString();
      upstream.headers.set("Location", login.toString());
      return new Response(null, { status: 302, headers: upstream.headers as never });
    }
    if (url.pathname === "/callback" && request.method === "GET") {
      const upstream = await oauth.finishUpstream<{ verifier: string }>(request as never);
      if (url.searchParams.has("error") || !url.searchParams.get("code")) return new Response("Seznam login cancelled. Restart connection in your MCP client.", { status: 400 });
      const tokens = await token({ grant_type: "authorization_code", code: url.searchParams.get("code")!,
        client_id: env.SEZNAM_CLIENT_ID, redirect_uri: `${env.PUBLIC_ORIGIN}/callback`, code_verifier: upstream.data.verifier });
      if (!tokens.scopes?.includes("email")) return new Response("Mailbox access was not granted.", { status: 403 });
      const response = await fetch("https://login.seznam.cz/api/v1/user", { headers: { Authorization: `Bearer ${tokens.access_token}` }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) return new Response("Unable to verify Seznam identity.", { status: 502 });
      const user = z.object({ email: z.string().email(), oauth_user_id: z.union([z.string(), z.number()]).transform(String) }).parse(await response.json());
      if (!allowed(env, user.email)) return new Response("This mailbox is not on the private tester allowlist.", { status: 403 });
      // Only a dynamically registered client has a KV registration to keep. A validated
      // CIMD client ID is its HTTPS document URL; completeAuthorization revalidates it.
      const { clientId } = upstream.request;
      if (!/^https:\/\//i.test(clientId) && !await oauth.updateClient(clientId, {})) {
        throw new AuthorizationError("invalid_request", { description: "Invalid client_id" });
      }
      const session: Session = { userId: user.oauth_user_id, email: user.email, accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token, expiresAt: Date.now() + tokens.expires_in * 1000 };
      const stub = env.MAILBOXES.get(env.MAILBOXES.idFromName(user.oauth_user_id));
      const saved = await stub.fetch("https://internal/init", { method: "POST", body: JSON.stringify(session) });
      if (!saved.ok) throw new Error("Unable to store connection");
      const result = await oauth.completeAuthorization({ request: upstream.request, userId: user.oauth_user_id,
        metadata: { label: user.email }, scope: upstream.request.scope,
        props: { userId: user.oauth_user_id, email: user.email } });
      upstream.headers.set("Location", result.redirectTo);
      return new Response(null, { status: 302, headers: upstream.headers as never });
    }
    if (url.pathname === "/") return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>eM — Seznam Email MCP</title><link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="any"><link rel="apple-touch-icon" href="/icon.png"><meta name="theme-color" content="#F47721"></head><body><main><img src="/icon.png" width="160" height="160" alt="Orange handwritten eM icon"><h1>Seznam Email MCP</h1><p>v${VERSION} · Private installation</p><p>Only mailboxes invited by this instance’s operator can connect to <a href="/mcp">/mcp</a> using OAuth.</p><p><a href="/icon.png" download="seznam-email-mcp.png">Download the 512 × 512 PNG icon</a> for ChatGPT’s app settings, or use the <a href="/icon.svg">SVG icon</a>.</p><p>Independent integration; not an official Seznam application.</p></main></body></html>`, {
      headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'" },
    });
    return new Response("Not found", { status: 404 });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) {
      // Only fixed messages go into diagnostics; request URLs contain OAuth state or codes.
      let message: string;
      switch (error.description) {
        case "Invalid client_id":
          message = "Unknown OAuth client. If Reconnect keeps showing this page, re-add the app in ChatGPT using OAuth so it registers a new client ID.";
          break;
        case "client_id is required":
          message = "Missing OAuth client ID. Start the connection from your MCP app settings.";
          break;
        case "Invalid redirect URI":
          message = "Invalid OAuth return URL. The app must use a callback URL registered for this client ID. Check the app registration.";
          break;
        default:
          message = "Authorization request invalid or expired. Restart account linking.";
      }
      console.warn("Account linking:", message);
      return new Response(message, { status: 400 });
    }
    if (error instanceof CimdFetchError) return new Response("Unable to verify the OAuth client metadata. Try linking again later.", { status: 502 });
    if (error instanceof TokenServiceUnavailable) return new Response(error.message, { status: 503, headers: { "Retry-After": "30" } });
    return new Response("Account linking failed. Verify the Seznam callback registration and try again.", { status: 502 });
  }
}

async function api(request: Request, env: Env, ctx: ExecutionContext) {
  const authCtx = ctx as unknown as { props: { userId: string; email: string }; auth: { scope: string[] } };
  if (!authCtx.auth?.scope.includes(SCOPE) || !authCtx.props?.userId || !allowed(env, authCtx.props.email)) return new Response("Forbidden", { status: 403 });
  const path = new URL(request.url).pathname;
  if (path !== "/mcp") return new Response("Not found", { status: 404 });
  if (path === "/mcp" && request.method !== "POST") return new Response("Use POST for stateless MCP", { status: 405 });
  let forwarded = request;
  if (request.method === "POST") {
    const reader = request.body?.getReader();
    let size = 0;
    const chunks: Uint8Array[] = [];
    if (reader) while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 160 * 1024) { await reader.cancel(); return new Response("Request too large", { status: 413 }); }
      chunks.push(part.value);
    }
    const body = Buffer.concat(chunks);
    try {
      const rpc = JSON.parse(body.toString());
      if (Array.isArray(rpc)) return new Response("Batch requests not supported", { status: 400 });
      const message = rpc.params?.arguments?.message;
      if (message) {
        if (Buffer.byteLength(JSON.stringify(message), "utf8") > 128 * 1024 ||
          (message.attachments ?? []).reduce((sum: number, a: { contentBase64?: string }) => sum + Buffer.byteLength(a.contentBase64 ?? "", "base64"), 0) > 64 * 1024) {
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "Hosted prototype limit: 64 KiB total attachments and 128 KiB message input." }] } });
        }
      }
    } catch { return new Response("Invalid request", { status: 400 }); }
    forwarded = new Request(request.url, { method: request.method, headers: request.headers, body });
  }
  return env.MAILBOXES.get(env.MAILBOXES.idFromName(authCtx.props.userId)).fetch(forwarded);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (!env.PUBLIC_ORIGIN) return new Response("Set PUBLIC_ORIGIN for this private deployment.", { status: 503 });
    if (new URL(request.url).origin !== env.PUBLIC_ORIGIN) return new Response("Invalid origin", { status: 400 });
    if (["/consent.css", "/icon.svg", "/icon.png", "/favicon.ico", "/favicon.svg", "/apple-touch-icon.png"].includes(new URL(request.url).pathname)) {
      if (!["GET", "HEAD"].includes(request.method)) return new Response("Method not allowed", { status: 405 });
      const assetUrl = new URL(request.url);
      if (assetUrl.pathname === "/favicon.svg") assetUrl.pathname = "/icon.svg";
      if (assetUrl.pathname === "/apple-touch-icon.png") assetUrl.pathname = "/icon.png";
      const asset = await env.ASSETS.fetch(new Request(assetUrl, { method: request.method }));
      const headers = new Headers(asset.headers);
      headers.set("X-Seznam-MCP-Version", VERSION);
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Cache-Control", "public, max-age=3600");
      return new Response(asset.body, { status: asset.status, headers });
    }
    // Construct once per request: never share user auth context across requests.
    const provider = new OAuthProvider<Env>({
      apiRoute: "/mcp", apiHandler: { fetch: api as never }, defaultHandler: { fetch: authorize as never },
      authorizeEndpoint: "/authorize", tokenEndpoint: "/oauth/token", clientRegistrationEndpoint: "/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [SCOPE, "offline_access"], requiredScopes: [SCOPE], accessTokenTTL: 3600,
      refreshTokenTTL: 7 * 24 * 3600,
      // New DCR entries are provisional. On verified sign-in, updateClient() uses the
      // explicitly undefined TTL to remove expiration; omitting it defaults to 90 days.
      clientRegistrationTTL: new URL(request.url).pathname === "/register" ? 30 * 24 * 3600 : undefined,
      resourceMetadata: { resource: env.PUBLIC_ORIGIN, authorization_servers: [env.PUBLIC_ORIGIN] },
    });
    try {
      const result = await provider.fetch(request as never, env, ctx as never);
      const headers = new Headers(result.headers as never);
      headers.set("Cache-Control", "no-store");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("X-Seznam-MCP-Version", VERSION);
      return new Response(result.body as never, { status: result.status, headers });
    } catch { return new Response("Service unavailable", { status: 503 }); }
  },
};
