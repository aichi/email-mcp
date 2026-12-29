import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { HostedMailbox, type MailboxStorage } from "../hosted/mailbox-service.js";
import { seal } from "../hosted/crypto.js";
import { MailService } from "../src/mail.js";
import type { MessageInput } from "../src/schemas.js";

class MemoryStorage implements MailboxStorage {
  private readonly data = new Map<string, unknown>();
  async get<T>(key: string) { return this.data.get(key) as T | undefined; }
  async put(entries: Record<string, unknown>) {
    for (const [key, value] of Object.entries(entries)) this.data.set(key, value);
  }
  async delete(key: string) { return this.data.delete(key); }
}

const settings = { origin: "https://worker.example", clientId: "test", tokenKey: randomBytes(32).toString("base64") };
function session(userId: string) {
  return { userId, email: `${userId}@example.com`, accessToken: "fixture", refreshToken: "fixture-refresh", expiresAt: Date.now() + 3600000 };
}
function call(mailbox: HostedMailbox, name: string, args: object) {
  return mailbox.handleMcp(new Request(`${settings.origin}/mcp`, { method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }));
}

test("temporary token failures leave the mailbox linked; successful retry rotates tokens; revocation challenges the client", async (t) => {
  const storage = new MemoryStorage();
  const mailbox = new HostedMailbox(storage, "a", settings);
  const expired = { ...session("a"), expiresAt: 0 };
  await mailbox.link(expired);
  const original = await storage.get("session");
  const responses = [new Response(null, { status: 503 }), new Response(null, { status: 429 }),
    new Error("network unavailable"), Response.json({ access_token: "renewed", refresh_token: "rotated", expires_in: 3600 }),
    Response.json({ error: "invalid_grant" }, { status: 400 })];
  t.mock.method(globalThis, "fetch", async () => {
    const response = responses.shift();
    if (response instanceof Error) throw response;
    assert.ok(response);
    return response;
  });
  for (let i = 0; i < 3; i++) {
    const unavailable = await call(mailbox, "get_signature", {});
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.get("WWW-Authenticate"), null);
    assert.ok(unavailable.headers.get("Retry-After"));
    assert.equal(await storage.get("session"), original);
  }
  const retry = await call(mailbox, "get_signature", {});
  assert.equal(retry.status, 200);
  assert.match(await retry.text(), /a@example\.com/);
  assert.notEqual(await storage.get("session"), original);
  await mailbox.link(expired);
  const revoked = await call(mailbox, "get_signature", {});
  assert.equal(revoked.status, 401);
  assert.match(revoked.headers.get("WWW-Authenticate")!, /invalid_token/);
  assert.equal(await storage.get("session"), undefined);
});

test("two mailboxes can send concurrently with the same request ID and recover only their own result", async (t) => {
  const submissions: string[] = [];
  t.mock.method(MailService.prototype, "sendEmail", async (message: MessageInput) => {
    submissions.push(message.to[0]!);
    return { accepted: message.to };
  });
  const requestId = "b45de9ec-df81-41bb-9554-1461a7509406";
  await Promise.all(["alice", "bob"].map(async (userId) => {
    const storage = new MemoryStorage();
    const open = () => new HostedMailbox(storage, userId, settings);
    await open().link(session(userId));
    const email = `${userId}@example.com`;
    const input = { requestId, message: { to: [email] } };
    for (let i = 0; i < 2; i++) {
      const response = await call(open(), "send_email", input);
      const rpc = await response.json() as { result: { content: { text: string }[] } };
      assert.deepEqual(JSON.parse(rpc.result.content[0]!.text), { accepted: [email] });
    }
  }));
  assert.deepEqual(submissions.sort(), ["alice@example.com", "bob@example.com"]);
});

test("pre-upgrade send result and uncertain draft markers are honored after the schema upgrade", async (t) => {
  const storage = new MemoryStorage();
  const mailbox = new HostedMailbox(storage, "a", settings);
  await mailbox.link(session("a"));
  const requestId = "b45de9ec-df81-41bb-9554-1461a7509406";
  const ref = { folder: "Drafts", uidValidity: "1", uid: 3 };
  const expectedSha256 = "a".repeat(64);
  const result = { messageId: "original-result" };
  // Hashes of the v0.1.11 parsed inputs, not computed with the current schema.
  await storage.put({
    [`send:${requestId}`]: { hash: "93343a5810cb32b6d1f8ef5f335e38b3a0d64f76a62e79b53c8198ac3bb542b3", result: seal(result, settings.tokenKey, "a") },
    "draft:672ea8a6393a7724669106499ac3dfdd44a2460c487b399e42229fac2180db04": { hash: "f09c7014e4e23d031c5c80be3b46b49527e36dc1542986c75196fe0d9c292388" },
  });
  const send = t.mock.method(MailService.prototype, "sendEmail", async () => { throw new Error("Unexpected send"); });
  const replay = await call(mailbox, "send_email", { requestId, message: { to: ["recipient@example.com"], text: "test" } });
  assert.match(await replay.text(), /original-result/);
  assert.equal(send.mock.callCount(), 0);
  const draft = t.mock.method(MailService.prototype, "sendDraft", async () => { throw new Error("Unexpected send"); });
  const args = { ref, expectedSha256, requestId: "2ad4a196-aaec-4d08-9742-20df9ac7e6ac" };
  const retry = await call(mailbox, "send_draft", args);
  assert.match(await retry.text(), /delivery is uncertain/);
  assert.equal(draft.mock.callCount(), 0);
});
