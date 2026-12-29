import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { validConsentPost } from "../hosted/consent.js";
import { consentPage } from "../hosted/consent-page.js";

test("the consent diagram identifies published clients without treating a registered name or return host as proof", () => {
  const client = { clientId: "test", clientName: "ChatGPT & Friends", scope: ["mail"],
    redirectUri: "https://chatgpt.com/callback", redirectHost: "chatgpt.com", redirectIsLoopback: false };
  for (const [clientDomain, app, publisher] of [
    ["chatgpt.com", "ChatGPT", "OpenAI"], ["claude.ai", "Claude", "Anthropic"],
    ["chatgpt.com.example.org", "Your app", "MCP client"], [undefined, "Your app", "MCP client"],
  ] as const) {
    const html = consentPage({ ...client, clientDomain }, "test-handle");
    assert.ok(html.includes(`<strong>${app}</strong><small>${publisher}</small>`));
    assert.ok(html.includes("ChatGPT &#38; Friends"));
    assert.ok(html.includes(clientDomain ?? "name not verified"));
    assert.ok(html.includes("<bdi>chatgpt.com</bdi>"));
  }
});

test("consent allows opaque or omitted Origin only with the matching transaction cookie", () => {
  const handle = "test-consent-handle";
  const hash = createHash("sha256").update(handle).digest("hex");
  const name = `__Host-oauth-consent-${hash.slice(0, 16)}`;
  const cookie = `${name}=${hash}`;
  const origin = "https://example.com";
  for (const value of [origin, "null", undefined]) {
    const headers = new Headers({ Cookie: cookie });
    if (value) headers.set("Origin", value);
    assert.equal(validConsentPost(headers, handle, origin), true);
    headers.delete("Cookie");
    assert.equal(validConsentPost(headers, handle, origin), false);
  }
  const invalid: Record<string, string>[] = [
    { Cookie: cookie, Origin: "https://attacker.example" },
    { Cookie: cookie, "Sec-Fetch-Site": "cross-site" },
    { Cookie: "unrelated=cookie" },
    { Cookie: `${name}=${"0".repeat(64)}` },
    { Cookie: cookie + "; " + cookie },
  ];
  for (const headers of invalid) assert.equal(validConsentPost(new Headers(headers), handle, origin), false);
  assert.equal(validConsentPost(new Headers({ Cookie: cookie }), "different-handle", origin), false);
});
