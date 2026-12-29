import assert from "node:assert/strict";
import { test } from "node:test";
import { mailFailureCode, mailFailureChain } from "../src/errors.js";
import { ImapFlow } from "imapflow";
import { MailService } from "../src/mail.js";

test("mail diagnostics return only static categories, never provider text", () => {
  assert.equal(mailFailureCode(new Error("proxy request failed, token=private")), "TCP_PROXY_CONNECT_FAILED");
  assert.equal(mailFailureCode(new TypeError("private email content")), "TYPE_ERROR");
  assert.equal(mailFailureCode({ code: "private-token", message: "private recipient" }), "UNKNOWN");
  assert.equal(mailFailureCode({ code: "ECONNRESET" }), "ECONNRESET");
  assert.equal(mailFailureCode({ code: "ETIMEOUT", message: "private response" }), "ETIMEOUT");
  assert.equal(mailFailureChain({ code: "ResponseProcessingFailed", _err: new TypeError("private contents") }), "ResponseProcessingFailed/TYPE_ERROR");
  assert.equal(mailFailureCode({ code: "ParserError13", message: "private response" }), "ParserError13");
  const cycle: { cause?: unknown } = {};
  cycle.cause = cycle;
  assert.equal(mailFailureChain(cycle), "UNKNOWN/UNKNOWN/UNKNOWN");
});

test("hosted IMAP disables optional extensions and diagnoses a disconnect without protocol content", async (t) => {
  t.mock.method(ImapFlow.prototype, "connect", async function (this: ImapFlow) {
    const options = (this as unknown as { options: { disableCompression: boolean; disableAutoEnable: boolean; secure: boolean; logger: { debug: (entry: unknown) => void } } }).options;
    assert.equal(options.disableCompression, true);
    assert.equal(options.disableAutoEnable, true);
    assert.equal(options.secure, true);
    options.logger.debug({ src: "c", msg: "3 AUTHENTICATE private-token" });
    this.emit("error", Object.assign(new Error("sensitive server response"), { code: "ECONNRESET" }));
    this.emit("close");
  });
  t.mock.method(ImapFlow.prototype, "list", async () => { throw Object.assign(new Error("private response"), { code: "NoConnection" }); });
  const mail = new MailService({ getCredentials: async () => ({ email: "test@seznam.cz", accessToken: "secret" }) },
    { clientId: "test", redirectUri: "http://localhost:3210/oauth/callback", sentCopyMode: "append" },
    { workersImap: true, diagnostics: true });
  await assert.rejects(mail.listFolders(), (error: Error) => {
    assert.match(error.message, /firstError=ECONNRESET, lastCommand=AUTHENTICATE, closed=true/);
    assert(!/private|sensitive|secret/.test(error.message));
    return true;
  });
});
