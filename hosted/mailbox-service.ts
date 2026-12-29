import { createHash } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { PublicError } from "../src/errors.js";
import { MailService } from "../src/mail.js";
import type { MessageRef, Signature } from "../src/schemas.js";
import { createMcpServer } from "../src/server.js";
import { seal, unseal } from "./crypto.js";
import { ReconnectRequired, token, TokenServiceUnavailable } from "./seznam.js";

export interface Session {
  userId: string;
  email: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

/** Scoped to one mailbox. A multi-key put must be atomic and durable before resolving. */
export interface MailboxStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(key: string): Promise<boolean>;
}

interface Settings {
  tokenKey: string;
  origin: string;
  clientId: string;
  workersSockets?: boolean;
}

type SendResult = Record<string, unknown>;
type SendMarker = { hash: string; result?: string };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** The hosting adapter must serialize link and MCP requests for each authenticated account. */
export class HostedMailbox {
  constructor(private readonly storage: MailboxStorage, private readonly owner: string, private readonly settings: Settings) {}

  async link(session: Session) {
    await this.storage.put({ session: seal(session, this.settings.tokenKey, this.owner) });
  }

  private async credentials(): Promise<Session> {
    const saved = await this.storage.get<string>("session");
    if (!saved) throw new ReconnectRequired("Seznam connection missing. Reconnect your account.");
    const session = unseal<Session>(saved, this.settings.tokenKey, this.owner);
    if (session.expiresAt >= Date.now() + 60_000) return session;
    if (!session.refreshToken) throw new ReconnectRequired("Seznam login expired. Reconnect your account.");
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: session.refreshToken });
    if (refreshed.scopes && !refreshed.scopes.includes("email")) throw new ReconnectRequired("Mailbox permission missing. Reconnect.");
    const next = { ...session, accessToken: refreshed.access_token, refreshToken: refreshed.refresh_token ?? session.refreshToken,
      expiresAt: Date.now() + refreshed.expires_in * 1000 };
    await this.link(next);
    return next;
  }

  private async sendOnce(requestId: string, content: unknown[], draft: MessageRef | undefined, send: () => Promise<SendResult>) {
    // Keep historical hashes, draft references, ciphertext and uncertain markers compatible.
    const hash = digest(content);
    const key = `send:${requestId}`;
    const draftKey = draft && `draft:${digest(draft)}`;
    const existing = await this.storage.get<SendMarker>(key) ?? (draftKey ? await this.storage.get<SendMarker>(draftKey) : undefined);
    if (existing) {
      if (existing.hash !== hash) throw new PublicError("Request ID or draft already used with different content.");
      if (existing.result) return unseal<SendResult>(existing.result, this.settings.tokenKey, this.owner);
      throw new PublicError("This send was attempted; its delivery is uncertain. Check Sent/the recipient. It will not be automatically repeated.");
    }
    const persist = (marker: SendMarker) => this.storage.put(draftKey ? { [key]: marker, [draftKey]: marker } : { [key]: marker });
    await persist({ hash }); // Only enter the mail operation after persisting the reservation.
    const result = await send();
    await persist({ hash, result: seal(result, this.settings.tokenKey, this.owner) });
    return result;
  }

  async handleMcp(request: Request): Promise<Response> {
    try { await this.credentials(); }
    catch (error) {
      if (error instanceof ReconnectRequired) {
        await this.storage.delete("session");
        return new Response("Reconnect Seznam account", { status: 401,
          headers: { "WWW-Authenticate": `Bearer resource_metadata="${this.settings.origin}/.well-known/oauth-protected-resource", error="invalid_token"` } });
      }
      if (error instanceof TokenServiceUnavailable) return new Response(error.message, { status: 503, headers: { "Retry-After": "30" } });
      if (error instanceof PublicError) return new Response(error.message, { status: 502 });
      throw error;
    }
    let invalidated = false;
    const { clientId, origin, tokenKey, workersSockets } = this.settings;
    const mail = new MailService({ getCredentials: () => this.credentials(), invalidate: () => { invalidated = true; } },
      { clientId, redirectUri: `${origin}/callback`, sentCopyMode: "append", maxMessageBytes: 512 * 1024, maxAttachmentBytes: 64 * 1024 }, {
        workersSmtp: workersSockets, workersImap: workersSockets, diagnostics: true,
        getSignature: async () => {
          const stored = await this.storage.get<string>("signature");
          return stored ? unseal<Signature>(stored, tokenKey, this.owner) : undefined;
        },
        setSignature: async (_email, signature) => {
          if (signature.text) await this.storage.put({ signature: seal(signature, tokenKey, this.owner) });
          else await this.storage.delete("signature");
        },
      });
    const server = createMcpServer(mail, true, {
      sendEmail: (message, id) => this.sendOnce(id, ["sendEmail", message], undefined, () => mail.sendEmail(message, id)),
      sendDraft: (ref, hash, id) => this.sendOnce(id, ["sendDraft", ref, hash], ref, () => mail.sendDraft(ref, hash, id)),
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request as never);
      // Finish the response before releasing the account's serialization boundary.
      return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers as never });
    } finally {
      if (invalidated) await this.storage.delete("session");
      await server.close();
    }
  }
}
