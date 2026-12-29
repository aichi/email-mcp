import assert from "node:assert/strict";
import { test } from "node:test";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { simpleParser } from "mailparser";
import { MailService, composeMessage, searchQuery } from "../src/mail.js";
import { messageSchema, searchSchema } from "../src/schemas.js";

const credentials = { email: "owner@seznam.cz", accessToken: "test-access-token" };
const config = { clientId: "test", redirectUri: "http://localhost:3210/oauth/callback", sentCopyMode: "append" as const };
const input = messageSchema.parse({ to: ["recipient@example.com"], bcc: ["private@example.com"], subject: "Příliš žluťoučký kůň", text: "Hello" });

test("MIME retains Bcc in drafts but removes it from transmitted message", async () => {
  const draft = await composeMessage(credentials.email, input, "<test@seznam.cz>", true);
  const sent = await composeMessage(credentials.email, input, "<test@seznam.cz>", false);
  const parsedDraft = await simpleParser(draft);
  const parsedSent = await simpleParser(sent);
  assert(parsedDraft.bcc);
  assert.equal(parsedSent.bcc, undefined);
  assert.equal(parsedSent.subject, input.subject);
  assert.equal(parsedSent.from?.value[0]?.address, credentials.email);
  assert.equal(parsedSent.messageId, "<test@seznam.cz>");
});

test("input validation prevents header injection, excess recipients and invalid dates", () => {
  assert.throws(() => messageSchema.parse({ subject: "Subject\r\nBcc: injected@example.com" }));
  assert.throws(() => messageSchema.parse({ to: Array(100).fill("a@example.com"), cc: ["b@example.com"] }));
  assert.throws(() => messageSchema.parse({ attachments: [{ path: "/etc/passwd" }] }));
  assert.throws(() => searchSchema.parse({ since: "2026-02-30" }));
  assert.deepEqual(searchQuery({ unread: true, subject: "hello" }, 15), { seen: false, subject: "hello", uid: "1:14" });
});

test("send is deduplicated and remains successful when saving Sent fails", async (t) => {
  let submitted = 0;
  let envelope: unknown;
  t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async (options: { envelope: unknown }) => {
      submitted++; envelope = options.envelope;
      return { accepted: ["recipient@example.com"], rejected: ["private@example.com"] };
    }, close: () => {},
  }));
  t.mock.method(ImapFlow.prototype, "connect", async () => { throw new Error("IMAP unavailable"); });
  const service = new MailService({ getCredentials: async () => credentials }, config);
  const [first, second] = await Promise.all([service.sendEmail(input, "same-request"), service.sendEmail(input, "same-request")]);
  assert.equal(submitted, 1);
  assert.deepEqual(first, second);
  assert.equal(first.submitted, true);
  assert.deepEqual(first.sentCopy, { saved: false });
  assert.deepEqual(first.rejected, ["private@example.com"]);
  assert.deepEqual(envelope, { from: credentials.email, to: ["recipient@example.com", "private@example.com"] });
  await assert.rejects(service.sendEmail({ ...input, text: "Changed" }, "same-request"), /different message content/);
});

test("uncertain SMTP failure is not retried under the same request ID", async (t) => {
  let submitted = 0;
  t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async () => { submitted++; throw new Error("Connection lost after DATA"); }, close: () => {},
  }));
  const service = new MailService({ getCredentials: async () => credentials }, config);
  await assert.rejects(service.sendEmail(input, "uncertain"));
  await assert.rejects(service.sendEmail(input, "uncertain"));
  assert.equal(submitted, 1);
});

test("stale UIDVALIDITY prevents fetching a different message", async (t) => {
  t.mock.method(ImapFlow.prototype, "connect", async function (this: ImapFlow) {
    this.mailbox = { path: "INBOX", delimiter: "/", flags: new Set(), uidValidity: 200n, uidNext: 2, exists: 1 };
  });
  t.mock.method(ImapFlow.prototype, "getMailboxLock", async () => ({ release() {} }));
  const fetched = t.mock.method(ImapFlow.prototype, "fetchOne", async () => false);
  const service = new MailService({ getCredentials: async () => credentials }, config);
  await assert.rejects(service.getEmail({ folder: "INBOX", uidValidity: "100", uid: 1 }, 200), /UIDVALIDITY changed/);
  assert.equal(fetched.mock.callCount(), 0);
});

test("rejected IMAP authorization invalidates credentials without executing a mailbox command", async (t) => {
  t.mock.method(ImapFlow.prototype, "connect", async () => {
    throw Object.assign(new Error("provider details must not escape"), { authenticationFailed: true });
  });
  const listed = t.mock.method(ImapFlow.prototype, "list", async () => []);
  let invalidated: string | undefined;
  const service = new MailService({
    getCredentials: async () => credentials,
    invalidate: (token) => { invalidated = token; },
  }, config);
  await assert.rejects(service.listFolders(), /Seznam rejected mailbox authorization/);
  assert.equal(invalidated, credentials.accessToken);
  assert.equal(listed.mock.callCount(), 0);
});

test("draft replacement appends before targeted deletion and reports cleanup failure", async (t) => {
  const operations: string[] = [];
  t.mock.method(ImapFlow.prototype, "connect", async function (this: ImapFlow) {
    this.mailbox = { path: "Drafts", delimiter: "/", flags: new Set(), uidValidity: 100n, uidNext: 3, exists: 1 };
    this.capabilities.set("UIDPLUS", true);
  });
  t.mock.method(ImapFlow.prototype, "list", async () => [{ path: "Drafts", specialUse: "\\Drafts", flags: new Set() }]);
  t.mock.method(ImapFlow.prototype, "getMailboxLock", async () => ({ release() {} }));
  t.mock.method(ImapFlow.prototype, "fetchOne", async () => ({ uid: 1, flags: new Set(["\\Draft"]), size: 100, source: Buffer.from("Subject: Original\r\n\r\nOriginal body") }));
  t.mock.method(ImapFlow.prototype, "append", async () => {
    operations.push("append"); return { uid: 2, uidValidity: 100n, destination: "Drafts" };
  });
  t.mock.method(ImapFlow.prototype, "messageDelete", async (uid: number, options: { uid: boolean }) => {
    operations.push("delete"); assert.equal(uid, 1); assert.equal(options.uid, true); return false;
  });
  const service = new MailService({ getCredentials: async () => credentials }, config);
  const result = await service.updateDraft({ folder: "Drafts", uidValidity: "100", uid: 1 }, input);
  assert.deepEqual(operations, ["append", "delete"]);
  assert.equal(result.originalRemoved, false);
  assert.deepEqual(result.ref, { folder: "Drafts", uidValidity: "100", uid: 2 });
  assert(result.warning);
});
