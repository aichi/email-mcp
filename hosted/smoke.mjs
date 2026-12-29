// Metadata and consent checks only; never follows the Seznam authorization URL.
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
const base = process.env.MCP_ORIGIN;
if (!base || !base.startsWith("https://") || new URL(base).origin !== base) {
  throw new Error("Set MCP_ORIGIN to your own Worker's HTTPS origin (without a path or trailing slash).");
}
const headers = { "User-Agent": "Mozilla/5.0" };
for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource"]) {
  const response = await fetch(base + path, { headers });
  assert.equal(response.status, 200);
  const metadata = await response.json();
  if (metadata.issuer) {
    assert(metadata.code_challenge_methods_supported.includes("S256"));
    assert.equal(metadata.client_id_metadata_document_supported, true);
    assert(metadata.token_endpoint_auth_methods_supported.includes("none"));
    assert(metadata.token_endpoint_auth_methods_supported.includes("private_key_jwt"));
    assert.equal(metadata.registration_endpoint, base + "/register");
  }
  else assert.equal(metadata.resource, base);
}
const unauthorized = await fetch(base + "/mcp", { headers, method: "POST", body: "{}" });
assert.equal(unauthorized.status, 401);
assert(unauthorized.headers.get("www-authenticate").includes("resource_metadata"));
const registration = await fetch(base + "/register", {
  method: "POST", headers: { ...headers, "Content-Type": "application/json" },
  body: JSON.stringify({ client_name: "Seznam MCP smoke test", redirect_uris: ["http://localhost:8977/callback"],
    token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
});
assert.equal(registration.status, 201);
const client = await registration.json();
const verifier = randomBytes(32).toString("base64url");
const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: "http://localhost:8977/callback",
  response_type: "code", scope: "mail offline_access", resource: base, state: randomBytes(16).toString("hex"),
  code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
const page = await fetch(base + "/authorize?" + params, { headers });
assert.equal(page.status, 200);
assert.equal(page.headers.get("x-frame-options"), "DENY");
assert(page.headers.get("content-security-policy").includes("https://login.seznam.cz"));
const html = await page.text();
const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
assert(handle);
const noCookie = await fetch(base + "/authorize", { method: "POST", headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded", Cookie: "", Origin: base },
  body: new URLSearchParams({ handle, decision: "approve" }), redirect: "manual" });
assert.equal(noCookie.status, 403);
const cookie = page.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
assert(cookie);
const wrongCookie = await fetch(base + "/authorize", { method: "POST",
  headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded", Cookie: "unrelated=value", Origin: "null" },
  body: new URLSearchParams({ handle, decision: "approve" }), redirect: "manual" });
assert.equal(wrongCookie.status, 403);
const approved = await fetch(base + "/authorize", { method: "POST",
  headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, Origin: "null" },
  body: new URLSearchParams({ handle, decision: "approve" }), redirect: "manual" });
assert.equal(approved.status, 302);
const login = new URL(approved.headers.get("location"));
assert.equal(login.origin, "https://login.seznam.cz");
assert.equal(login.searchParams.get("redirect_uri"), base + "/callback");
assert.equal(login.searchParams.get("scope"), "identity,email");
const forged = await fetch(base + "/callback?state=" + randomBytes(32).toString("base64url") + "&code=invalid", { headers, redirect: "manual" });
assert.equal(forged.status, 400);
console.log("PASS: OAuth discovery, protected endpoint, DCR, consent page, CSRF rejection, upstream redirect and forged callback rejection. No mailbox login or send attempted.");
