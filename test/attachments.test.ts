import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { simpleParser } from "mailparser";
import { composeMessage, MailService, sourceSha256, withoutBcc } from "../src/mail.js";
import { attachmentSchema, messageSchema } from "../src/schemas.js";

const credentials = { email: "owner@seznam.cz", accessToken: "fake-token" };
const ref = { folder: "Drafts", uidValidity: "100", uid: 1 };
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZ0AAAAASUVORK5CYII=", "base64");
const input = messageSchema.parse({
  to: ["recipient@example.com"], bcc: ["private@example.com"],
  subject: "Český HTML test", text: "Příliš žluťoučký kůň.",
  html: '<p>Příliš <strong>žluťoučký</strong> kůň.</p><img src="cid:test-image">',
  attachments: [{ filename: "obrazek.png", contentType: "image/png", contentBase64: image.toString("base64"), contentId: "test-image" }],
});
const config = { clientId: "test", redirectUri: "http://localhost:3210/oauth/callback", sentCopyMode: "server" as const };

function mailbox(t: TestContext, raw: Buffer) {
  t.mock.method(ImapFlow.prototype, "connect", async function (this: ImapFlow) {
    this.mailbox = { path: "Drafts", delimiter: "/", flags: new Set(), uidValidity: 100n, uidNext: 2, exists: 1 };
    this.capabilities.set("UIDPLUS", true);
  });
  t.mock.method(ImapFlow.prototype, "list", async () => [{ path: "Drafts", specialUse: "\\Drafts", flags: new Set() }]);
  t.mock.method(ImapFlow.prototype, "getMailboxLock", async () => ({ release() {} }));
  return t.mock.method(ImapFlow.prototype, "fetchOne", async () => ({ uid: 1, flags: new Set(["\\Draft"]), size: raw.length, source: raw }));
}

test("Czech HTML and inline attachment bytes survive composition and Bcc stripping", async () => {
  const raw = await composeMessage(credentials.email, input, "<test@seznam.cz>", true);
  const clean = withoutBcc(raw);
  const parsed = await simpleParser(clean, { skipImageLinks: true });
  assert.equal(parsed.subject, input.subject);
  assert.match(parsed.html || "", /žluťoučký/);
  assert.match(parsed.html || "", /cid:test-image/);
  assert.equal(parsed.bcc, undefined);
  assert.deepEqual(parsed.attachments[0]?.content, image);
  assert.equal(parsed.attachments[0]?.contentDisposition, "inline");
  assert.deepEqual(clean.subarray(clean.indexOf("\r\n\r\n") + 4), raw.subarray(raw.indexOf("\r\n\r\n") + 4));
  const folded = Buffer.from("From: owner@seznam.cz\r\nBcc: hidden@example.com,\r\n second@example.com\r\nSubject: test\r\n\r\nBcc: body stays");
  assert.equal(withoutBcc(folded).toString(), "From: owner@seznam.cz\r\nSubject: test\r\n\r\nBcc: body stays");
});

test("attachment schema rejects filesystem/URL input, traversal, invalid base64 and excess bytes", () => {
  const base = { filename: "test.png", contentType: "image/png", contentBase64: image.toString("base64") };
  for (const changes of [{ path: "/etc/passwd" }, { href: "http://localhost/" }, { filename: "../x" }, { contentBase64: "!!!!" }, { contentId: "x\r\nInjected: y" }]) {
    assert.throws(() => attachmentSchema.parse({ ...base, ...changes }));
  }
  const large = { ...base, contentBase64: Buffer.alloc(3 * 1024 * 1024).toString("base64") };
  assert.throws(() => messageSchema.parse({ attachments: [large, large] }));
});

test("full 5 MiB attachment validates without regex stack overflow", () => {
  const contentBase64 = Buffer.alloc(5 * 1024 * 1024, 0x61).toString("base64");
  assert.equal(messageSchema.parse({ attachments: [{ filename: "large.bin", contentType: "application/octet-stream", contentBase64 }] }).attachments?.length, 1);
  for (const contentBase64 of ["====", "a===", "YW=J", "YWJ=", "YWJj="]) {
    assert.throws(() => attachmentSchema.parse({ filename: "x", contentType: "text/plain", contentBase64 }));
  }
});

test("getAttachment returns exact PDF bytes read-only and rejects oversized or missing attachments", async (t) => {
  const pdf = Buffer.from("%PDF-1.4\nSynthetic test PDF bytes\n%%EOF");
  const raw = await composeMessage(credentials.email, messageSchema.parse({ attachments: [{
    filename: "instructions.pdf", contentType: "application/pdf", contentBase64: pdf.toString("base64"),
  }] }), "<pdf@seznam.cz>", true);
  const fetch = mailbox(t, raw);
  const lock = t.mock.method(ImapFlow.prototype, "getMailboxLock", async (_path: string, options: { readOnly?: boolean }) => {
    assert.equal(options.readOnly, true); return { release() {} };
  });
  const service = new MailService({ getCredentials: async () => credentials }, config);
  const result = await service.getAttachment(ref, 0);
  assert.deepEqual(Buffer.from(result.contentBase64, "base64"), pdf);
  assert.equal(result.contentType, "application/pdf");
  assert.equal(result.sha256, sourceSha256(pdf));
  assert(lock.mock.callCount());
  await assert.rejects(service.getAttachment(ref, 2), /index not found/);
  const oversized = await composeMessage(credentials.email, messageSchema.parse({ attachments: [{
    filename: "large.bin", contentType: "application/octet-stream", contentBase64: Buffer.alloc(65537).toString("base64"),
  }] }), "<large@seznam.cz>", true);
  fetch.mock.mockImplementation(async () => ({ uid: 1, flags: new Set<string>(), size: oversized.length, source: oversized }));
  await assert.rejects(service.getAttachment(ref, 0), /64 KiB/);
});

test("send_draft sends saved MIME with attachments once, then deletes only that draft", async (t) => {
  const raw = await composeMessage(credentials.email, input, "<test@seznam.cz>", true);
  mailbox(t, raw);
  const order: string[] = [];
  t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async (options: { raw: Buffer; envelope: { to: string[] } }) => {
      order.push("send");
      const parsed = await simpleParser(options.raw);
      assert.equal(parsed.bcc, undefined);
      assert.deepEqual(parsed.attachments[0]?.content, image);
      assert.deepEqual(options.envelope.to, ["recipient@example.com", "private@example.com"]);
      return { accepted: options.envelope.to, rejected: [] };
    }, close() {},
  }));
  t.mock.method(ImapFlow.prototype, "messageDelete", async (uid: number, options: { uid: boolean }) => {
    order.push("delete"); assert.equal(uid, 1); assert.equal(options.uid, true); return true;
  });
  const service = new MailService({ getCredentials: async () => credentials }, config);
  const results = await Promise.all([
    service.sendDraft(ref, sourceSha256(raw), "same"),
    service.sendDraft(ref, sourceSha256(raw), "same"),
    service.sendDraft(ref, sourceSha256(raw), "different-id"),
  ]);
  assert.deepEqual(order, ["send", "delete"]);
  assert.equal(results[0]?.draftRemoved, true);
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[0], results[2]);
});

test("send_draft rejects changed content before SMTP and retains partially delivered drafts", async (t) => {
  const raw = await composeMessage(credentials.email, input, "<test@seznam.cz>", true);
  mailbox(t, raw);
  const smtp = t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async () => ({ accepted: ["recipient@example.com"], rejected: ["private@example.com"] }), close() {},
  }));
  const deleted = t.mock.method(ImapFlow.prototype, "messageDelete", async () => true);
  const service = new MailService({ getCredentials: async () => credentials }, config);
  await assert.rejects(service.sendDraft(ref, "0".repeat(64), "stale"), /Draft changed/);
  assert.equal(smtp.mock.callCount(), 0);
  const result = await service.sendDraft(ref, sourceSha256(raw), "current");
  assert.equal(result.submitted, true);
  assert.equal(result.draftRemoved, false);
  assert.equal(deleted.mock.callCount(), 0);
});

test("uncertain draft delivery is not retried, and draft is retained", async (t) => {
  const raw = await composeMessage(credentials.email, input, "<test@seznam.cz>", true);
  mailbox(t, raw);
  const smtp = t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async () => { throw new Error("Connection lost after DATA"); }, close() {},
  }));
  const deleted = t.mock.method(ImapFlow.prototype, "messageDelete", async () => true);
  const service = new MailService({ getCredentials: async () => credentials }, config);
  await assert.rejects(service.sendDraft(ref, sourceSha256(raw), "first"));
  await assert.rejects(service.sendDraft(ref, sourceSha256(raw), "retry"));
  assert.equal(smtp.mock.callCount(), 1);
  assert.equal(deleted.mock.callCount(), 0);
});

test("draft cleanup failure reports successful submission without throwing", async (t) => {
  const raw = await composeMessage(credentials.email, input, "<test@seznam.cz>", true);
  mailbox(t, raw);
  t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async () => ({ accepted: ["recipient@example.com", "private@example.com"], rejected: [] }), close() {},
  }));
  t.mock.method(ImapFlow.prototype, "messageDelete", async () => { throw new Error("Offline"); });
  const service = new MailService({ getCredentials: async () => credentials }, config);
  const result = await service.sendDraft(ref, sourceSha256(raw), "first");
  assert.equal(result.submitted, true);
  assert.equal(result.draftRemoved, false);
  assert.match(result.draftWarning as string, /Do not send again/);
});
