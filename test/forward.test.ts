import assert from "node:assert/strict";
import { test } from "node:test";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { simpleParser } from "mailparser";
import { composeMessage, MailService } from "../src/mail.js";
import { forwardHtml } from "../src/composition.js";
import { messageSchema } from "../src/schemas.js";

const ref = { folder: "INBOX", uidValidity: "1", uid: 1 };
const credentials = { email: "owner@seznam.cz", accessToken: "fake" };
const pdf = Buffer.from("%PDF-1.4\nforward-test\n%%EOF");
const image = Buffer.from("image test bytes");

test("forward schema requires recipients and forbids reply+forward", () => {
  assert.throws(() => messageSchema.parse({ forwardMessage: ref }));
  assert.throws(() => messageSchema.parse({ forwardMessage: ref, replyToMessage: ref, to: ["a@example.com"] }));
});

test("forward HTML reconstructs formatting and CID images but drops executable/remote content", () => {
  const html = forwardHtml('<html><head><style>x</style></head><body><p onclick="bad()">Hello &amp; <b>world</b></p><script>bad()</script><svg><a>svg</a></svg><img src="https://tracker.test/p"><img src="cid:old" onerror="bad()"><a href="javascript:bad()">bad link</a><a href="https://example.com">ok</a></body></html>', new Map([["old", "new"]]));
  assert.match(html, /<b>world<\/b>/);
  assert.match(html, /src="cid:new"/);
  assert.match(html, /href="https:\/\/example.com\//);
  assert(!/onclick|onerror|<script|<style|<svg|tracker|javascript:/.test(html));
});

test("draft/direct forwards copy bytes and inline images, omit Bcc/threading, respect opt-out and limits", async (t) => {
  const original = await composeMessage("sender@example.com", messageSchema.parse({
    to: [credentials.email], cc: ["cc@example.com"], bcc: ["hidden@example.com"], subject: "Original",
    text: "Original text", html: '<p>Original <b>HTML</b></p><img src="cid:logo"><img src="https://tracker.test/x">',
    attachments: [
      { filename: "logo.png", contentType: "image/png", contentId: "logo", contentBase64: image.toString("base64") },
      { filename: "instructions.pdf", contentType: "application/pdf", contentBase64: pdf.toString("base64") },
    ],
  }), "<original@example.com>", true);
  t.mock.method(ImapFlow.prototype, "connect", async function (this: ImapFlow) {
    this.mailbox = { path: "INBOX", delimiter: "/", flags: new Set(), uidValidity: 1n, uidNext: 2, exists: 1 };
  });
  t.mock.method(ImapFlow.prototype, "getMailboxLock", async (_path: string, options: { readOnly?: boolean }) => {
    assert.equal(options.readOnly, true); return { release() {} };
  });
  t.mock.method(ImapFlow.prototype, "fetchOne", async () => ({ uid: 1, flags: new Set(), size: original.length, source: original }));
  t.mock.method(ImapFlow.prototype, "list", async () => [{ path: "drafts", specialUse: "\\Drafts", flags: new Set() }]);
  const drafted: Buffer[] = [];
  t.mock.method(ImapFlow.prototype, "append", async (_folder: string, raw: Buffer) => { drafted.push(raw); return { uid: 2, uidValidity: 1n }; });
  const sent: Buffer[] = [];
  t.mock.method(nodemailer, "createTransport", () => ({ sendMail: async (options: { raw: Buffer; envelope: { to: string[] } }) => {
    assert.deepEqual(options.envelope.to, ["new@example.com"]); sent.push(options.raw); return { accepted: options.envelope.to, rejected: [] };
  }, close() {} }));
  const config = { clientId: "test", redirectUri: "http://localhost:3210/oauth/callback", sentCopyMode: "server" as const, maxAttachmentBytes: 65536 };
  const mail = new MailService({ getCredentials: async () => credentials }, config);
  await mail.setSignature({ text: "Owner signature" });
  const input = messageSchema.parse({ to: ["new@example.com"], text: "Please see below", forwardMessage: ref,
    inReplyTo: "<should-not-be-used@example.com>", references: ["<should-not-be-used@example.com>"] });
  await mail.createDraft(input);
  await mail.sendEmail(input, "forward-send");
  await mail.sendEmail(input, "forward-send");
  assert.equal(sent.length, 1);
  for (const raw of [drafted[0]!, sent[0]!]) {
    const parsed = await simpleParser(raw, { skipImageLinks: true });
    assert.equal(parsed.subject, "Fwd: Original");
    assert.equal(parsed.inReplyTo, undefined);
    assert.equal(parsed.references, undefined);
    assert.equal(parsed.bcc, undefined);
    assert(!raw.toString().includes("hidden@example.com"));
    assert(parsed.text!.indexOf("Please see below") < parsed.text!.indexOf("Owner signature"));
    assert(parsed.text!.indexOf("Owner signature") < parsed.text!.indexOf("Forwarded message"));
    assert.deepEqual(parsed.attachments.find((a) => a.filename === "instructions.pdf")?.content, pdf);
    const inline = parsed.attachments.find((a) => a.filename === "logo.png")!;
    assert.deepEqual(inline.content, image);
    assert.notEqual(inline.cid, "logo");
    assert((parsed.html || "").includes(`cid:${inline.cid}`));
    assert(!(parsed.html || "").includes("tracker.test"));
  }
  await mail.createDraft({ ...input, includeOriginalAttachments: false });
  const omitted = await simpleParser(drafted[1]!);
  assert.equal(omitted.attachments.length, 0);
  assert(!(omitted.html || "").includes("cid:"));
  await mail.createDraft({ ...input, format: "text" });
  const plain = await simpleParser(drafted[2]!);
  assert.equal(plain.html, false);
  assert.equal(plain.attachments.length, 2);
  assert(plain.attachments.every((a) => a.contentDisposition === "attachment"));
  const limited = new MailService({ getCredentials: async () => credentials }, { ...config, maxAttachmentBytes: 1 });
  await assert.rejects(limited.createDraft(input), /size limit/);
  await assert.rejects(limited.sendEmail(input, "oversized"), /size limit/);
  assert.equal(sent.length, 1);
  assert.equal(drafted.length, 3);
});
