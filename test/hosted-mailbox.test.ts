/// <reference types="@cloudflare/workers-types" />
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Mailbox } from "../hosted/mailbox.js";
import { MailService } from "../src/mail.js";
import type { Env } from "../hosted/types.js";

test("hosted send markers survive object recreation and isolate users", async (t) => {
  const data = new Map<string, unknown>();
  data.set("download:old", { encrypted: "old-file" });
  const oldRate = { hour: Math.floor(Date.now() / 3600000), count: 120 };
  data.set("rate", oldRate);
  data.set("sentCount", 1000); // Existing installations may already have reached the retired cap.
  let alarmDeleted = false;
  let initialization: Promise<unknown> = Promise.resolve();
  const state = {
    blockConcurrencyWhile: (callback: () => Promise<unknown>) => { initialization = callback(); return initialization; },
    id: { toString: () => "user-a" },
    storage: {
      get: async (key: string) => data.get(key),
      list: async ({ prefix }: { prefix: string }) => new Map([...data].filter(([key]) => key.startsWith(prefix))),
      deleteAlarm: async () => { alarmDeleted = true; },
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        if (typeof key === "string") data.set(key, value);
        else for (const [k, v] of Object.entries(key)) data.set(k, v);
      }, delete: async (key: string) => data.delete(key),
    },
  } as unknown as DurableObjectState;
  const env = { TOKEN_KEY: randomBytes(32).toString("base64"), PUBLIC_ORIGIN: "https://example.com", SEZNAM_CLIENT_ID: "test" } as Env;
  let submitted = 0;
  t.mock.method(MailService.prototype, "sendEmail", async () => { submitted++; return { submitted: true, messageId: "test" }; });
  const make = () => new Mailbox(state, env);
  const first = make();
  await initialization;
  assert(!data.has("download:old"));
  assert.equal(alarmDeleted, true);
  assert.equal(data.get("downloadsRetired"), true);
  await first.fetch(new Request("https://internal/init", { method: "POST", body: JSON.stringify({
    userId: "a", email: "owner@seznam.cz", accessToken: "fake-secret", expiresAt: Date.now() + 3600000,
  }) }));
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_email", arguments: {
    requestId: "b45de9ec-df81-41bb-9554-1461a7509406", message: { to: ["recipient@example.com"], text: "test" },
  } } };
  const call = (mailbox: Mailbox) => mailbox.fetch(new Request("https://example.com/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify(rpc),
  }));
  const response = await call(first);
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { result: { isError?: boolean } }).result.isError, undefined);
  const repeated = await call(make());
  assert.equal(repeated.status, 200);
  assert.equal(submitted, 1);
  assert.equal((await make().fetch(new Request("https://example.com/downloads/old"))).status, 404);
  const withFile = { ...rpc, params: { name: "send_email", arguments: {
    ...rpc.params.arguments, requestId: "7808bdfa-01a3-4b09-a8b1-d757a1d215cb",
    files: [{ file_id: "file-1", download_url: "https://files.oaiusercontent.com/synthetic?token=private-url" }],
  } } };
  const fileCall = (mailbox: Mailbox) => mailbox.fetch(new Request("https://example.com/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify(withFile),
  }));
  const rejected = await fileCall(make());
  assert.equal((await rejected.json() as { result: { isError: boolean } }).result.isError, true);
  assert.equal(submitted, 1);
  assert(!data.has("send:7808bdfa-01a3-4b09-a8b1-d757a1d215cb"));
  assert(!JSON.stringify([...data]).includes("private-url"));
  assert(!JSON.stringify([...data]).includes("fake-secret"));
  const signatureCall = (mailbox: Mailbox, name: string, args: object) => mailbox.fetch(new Request("https://example.com/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }),
  }));
  assert.equal((await signatureCall(make(), "set_signature", { signature: { text: "PRIVATE SIGNATURE" } })).status, 200);
  assert(!JSON.stringify([...data]).includes("PRIVATE SIGNATURE"));
  const restored = await signatureCall(make(), "get_signature", {});
  assert.match(await restored.text(), /PRIVATE SIGNATURE/);
  assert.deepEqual(data.get("rate"), oldRate); // Legacy exhausted counters cannot block or count new calls.
  assert.equal(data.get("sentCount"), 1000);
  const other = new Mailbox({ ...state, id: { toString: () => "user-b" } } as unknown as DurableObjectState, env);
  await assert.rejects(call(other)); // ciphertext from A cannot be read in B
});
