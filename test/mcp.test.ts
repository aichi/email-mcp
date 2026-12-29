import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/server.js";
import { MailService } from "../src/mail.js";
import { PublicError } from "../src/errors.js";
import { VERSION } from "../src/version.js";

test("MCP handshake, twelve tools, schema validation and safe authentication errors", async (t) => {
  let authCalls = 0;
  const service = new MailService({ getCredentials: async () => {
    authCalls++;
    throw new PublicError("Authentication required: complete browser login.");
  } }, { clientId: "test", redirectUri: "http://localhost:3210/oauth/callback", sentCopyMode: "append" });
  const server = createMcpServer(service);
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(a), client.connect(b)]);
  assert.equal(client.getServerVersion()?.version, VERSION);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["list_folders", "list_emails", "get_email", "search_emails", "create_draft", "update_draft", "send_email", "send_draft", "get_attachment", "get_signature", "extract_signature", "set_signature"].sort());
  assert.equal(tools.find((tool) => tool.name === "send_email")?.annotations?.destructiveHint, true);
  for (const name of ["create_draft", "send_email"]) {
    const tool = tools.find((item) => item.name === name)!;
    assert.equal(tool._meta?.["openai/fileParams"], undefined);
    assert(!("files" in (tool.inputSchema.properties ?? {})));
    const rejected = await client.callTool({ name, arguments: { message: { to: ["recipient@example.com"] },
      ...(name === "send_email" ? { requestId: "1db2a9c4-cc59-4379-a448-f7c58b9c8b18" } : {}), files: ["file-unsupported"] } });
    assert.equal(rejected.isError, true);
  }
  const invalid = await client.callTool({ name: "list_emails", arguments: { limit: 1000 } });
  assert.equal(invalid.isError, true);
  assert.equal(authCalls, 0);
  const login = await client.callTool({ name: "list_folders", arguments: {} });
  assert.equal(login.isError, true);
  assert.match(JSON.stringify(login.content), /Authentication required/);
  assert.equal(authCalls, 1);
});

test("get_attachment delivers an embedded binary resource through MCP", async (t) => {
  const ref = { folder: "INBOX", uidValidity: "1", uid: 1 };
  const bytes = Buffer.from("%PDF-1.4\nMCP binary test\n%%EOF");
  const service = new MailService({ getCredentials: async () => { throw new Error("No network expected"); } },
    { clientId: "test", redirectUri: "http://localhost:3210/oauth/callback", sentCopyMode: "append" });
  t.mock.method(service, "getAttachment", async () => ({ ref, index: 0, filename: "instructions.pdf", contentType: "application/pdf",
    size: bytes.length, sha256: "synthetic-checksum", contentBase64: bytes.toString("base64") }));
  const server = createMcpServer(service, true);
  const client = new Client({ name: "binary-test", version: "1.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(a), client.connect(b)]);
  const response = await client.callTool({ name: "get_attachment", arguments: { ref, index: 0 } });
  const content = response.content as Array<{ type: string; text?: string; resource?: { uri: string; mimeType: string; blob: string } }>;
  assert.equal(response.isError, undefined);
  assert.equal(content[1]?.type, "resource");
  assert.equal(content[1]?.resource?.mimeType, "application/pdf");
  assert.deepEqual(Buffer.from(content[1]!.resource!.blob, "base64"), bytes);
  assert(!content[0]!.text!.includes(bytes.toString("base64")));
});
