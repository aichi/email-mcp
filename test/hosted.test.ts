import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { seal, unseal } from "../hosted/crypto.js";

test("hosted credential encryption is randomized and bound to its mailbox", () => {
  const key = randomBytes(32).toString("base64");
  const session = { accessToken: "private-token", refreshToken: "private-refresh", email: "test@example.com" };
  const encrypted = seal(session, key, "mailbox-A");
  assert(!encrypted.includes("private-token"));
  assert.notEqual(encrypted, seal(session, key, "mailbox-A"));
  assert.deepEqual(unseal(encrypted, key, "mailbox-A"), session);
  assert.throws(() => unseal(encrypted, key, "mailbox-B"));
  assert.throws(() => unseal(encrypted, randomBytes(32).toString("base64"), "mailbox-A"));
  const tampered = Buffer.from(encrypted, "base64");
  tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
  assert.throws(() => unseal(tampered.toString("base64"), key, "mailbox-A"));
});
