import { createHash, randomUUID } from "node:crypto";
import { ImapFlow, type FetchMessageObject, type SearchObject, type AppendResponseObject } from "imapflow";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { simpleParser, type AddressObject } from "mailparser";
import type { CredentialProvider, Credentials } from "./auth.js";
import type { Config } from "./config.js";
import { PublicError, mailFailureCode, mailFailureChain } from "./errors.js";
import { messageSchema, type MessageInput, type MessageRef, type PageInput, type SearchInput, type Signature } from "./schemas.js";
import { composeBody, forwardHtml, signatureCandidate, type OriginalMessage } from "./composition.js";
import { smtpSocket } from "./smtp-socket.js";
import { WorkersImapFlow } from "./workers-imap.js";

const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
const metadataQuery = { uid: true, envelope: true, flags: true, size: true, internalDate: true };

export function searchQuery(criteria: SearchInput, beforeUid?: number): SearchObject {
  const { unread, ...rest } = criteria;
  return {
    ...rest,
    ...(unread === undefined ? {} : { seen: !unread }),
    ...(beforeUid === undefined ? {} : { uid: `1:${beforeUid - 1}` }),
    ...(Object.keys(criteria).length === 0 && beforeUid === undefined ? { all: true } : {}),
  };
}

export async function composeMessage(email: string, input: MessageInput, messageId: string, keepBcc: boolean) {
  // HTML is an actual server default, not merely advice in a tool description.
  input = composeBody(input);
  const compiled = new MailComposer({
    from: { address: email, name: "" },
    to: input.to.map((address) => ({ address, name: "" })),
    cc: input.cc.map((address) => ({ address, name: "" })),
    bcc: input.bcc.map((address) => ({ address, name: "" })),
    subject: input.subject, text: input.text, html: input.html,
    inReplyTo: input.inReplyTo, references: input.references,
    messageId, date: new Date(),
    attachments: input.attachments?.map((a) => ({
      filename: a.filename, contentType: a.contentType,
      content: Buffer.from(a.contentBase64, "base64"), cid: a.contentId,
      contentDisposition: a.disposition ?? (a.contentId ? "inline" : "attachment"),
    })),
    disableFileAccess: true, disableUrlAccess: true,
  }).compile();
  compiled.keepBcc = keepBcc;
  const raw = await compiled.build();
  if (raw.length > MAX_MESSAGE_BYTES) throw new PublicError("Composed message exceeds the 10 MiB limit.");
  return raw;
}

export function sourceSha256(source: Buffer) {
  return createHash("sha256").update(source).digest("hex");
}

/** Remove private recipient headers without changing MIME parts or attachment bytes. */
export function withoutBcc(source: Buffer): Buffer {
  const boundary = source.indexOf("\r\n\r\n");
  if (boundary < 0) throw new PublicError("Draft MIME headers must use CRLF line endings.");
  const headers = source.subarray(0, boundary).toString("latin1").split(/\r\n(?![ \t])/);
  if (headers.some((line) => /^resent-/i.test(line))) throw new PublicError("Sending drafts with Resent headers is not supported.");
  return Buffer.concat([
    Buffer.from(headers.filter((line) => !/^bcc:/i.test(line)).join("\r\n") + "\r\n\r\n", "latin1"),
    source.subarray(boundary + 4),
  ]);
}

function currentMailbox(client: ImapFlow, expected?: string) {
  if (!client.mailbox) throw new PublicError("No mailbox is selected.");
  if (expected && client.mailbox.uidValidity.toString() !== expected) {
    throw new PublicError("Mailbox UIDVALIDITY changed. List or search messages again before using this reference.");
  }
  return client.mailbox;
}

function summary(folder: string, uidValidity: string, message: FetchMessageObject) {
  return {
    ref: { folder, uidValidity, uid: message.uid },
    ...message.envelope,
    internalDate: message.internalDate,
    size: message.size,
    flags: [...(message.flags ?? [])],
  };
}

function appendedRef(folder: string, result: AppendResponseObject | false): MessageRef | null {
  if (!result || !result.uid || !result.uidValidity) return null;
  return { folder, uid: result.uid, uidValidity: result.uidValidity.toString() };
}

export class MailService {
  private writes: Promise<unknown> = Promise.resolve();
  private sends = new Map<string, { hash: string; result: Promise<Record<string, unknown>> }>();
  private draftSends = new Map<string, Promise<Record<string, unknown>>>();
  private signatures = new Map<string, Signature>();

  constructor(private readonly auth: CredentialProvider, private readonly config: Config,
    private readonly runtime: {
      workersSmtp?: boolean;
      workersImap?: boolean;
      diagnostics?: boolean;
      getSignature?: (email: string) => Promise<Signature | undefined>;
      setSignature?: (email: string, signature: Signature) => Promise<void>;
    } = {}) {}

  private async imap<T>(operation: (client: ImapFlow, credentials: Credentials) => Promise<T>): Promise<T> {
    const credentials = await this.auth.getCredentials();
    let firstError: string | undefined;
    let lastCommand = "NONE";
    let closed = false;
    let lastResponse = "NONE";
    const failureEvents: string[] = [];
    const startedAt = Date.now();
    const captureError = (error: unknown) => {
      const code = mailFailureChain(error);
      firstError ??= code;
      if (failureEvents.length < 5 && failureEvents[failureEvents.length - 1] !== code) failureEvents.push(code);
    };
    // Inspect only command verbs/error categories in memory. Never retain protocol text.
    const diagnosticLogger = (entry: { err?: unknown; src?: string; msg?: unknown }) => {
      if (entry.err) captureError(entry.err);
      if (entry.src === "c" && typeof entry.msg === "string") {
        const verb = entry.msg.match(/^\S+\s+(CAPABILITY|ID|AUTHENTICATE|NAMESPACE|COMPRESS|ENABLE|LIST|LSUB|SELECT|EXAMINE|FETCH|UID|SEARCH|LOGOUT|NOOP)\b/);
        if (verb) lastCommand = verb[1]!;
      }
    };
    const Client = this.runtime.workersImap ? WorkersImapFlow : ImapFlow;
    const client = new Client({
      host: "imap.seznam.cz", port: 993, secure: true,
      auth: { user: credentials.email, accessToken: credentials.accessToken },
      logger: this.runtime.diagnostics ? { debug: diagnosticLogger, info: diagnosticLogger, warn: diagnosticLogger, error: diagnosticLogger } : false,
      disableAutoIdle: true,
      // Workers stream/zlib semantics differ from Node's after COMPRESS negotiation.
      // TLS still encrypts all traffic; optional protocol compression is unnecessary.
      ...(this.runtime.workersImap ? { disableCompression: true, disableAutoEnable: true } : {}),
      connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
      maxLiteralSize: (this.config.maxMessageBytes ?? MAX_MESSAGE_BYTES) + 1024,
      maxResponseSize: (this.config.maxMessageBytes ?? MAX_MESSAGE_BYTES) + 1024 * 1024,
    });
    // ImapFlow reports connection failures through rejected commands as well as events.
    client.on("error", captureError);
    client.on("close", () => { closed = true; });
    client.on("response", (response) => {
      if (["OK", "NO", "BAD", "BYE"].includes(response.response)) lastResponse = response.response;
    });
    let stage = "connect/authenticate";
    try {
      await client.connect();
      stage = "mailbox operation";
      return await operation(client, credentials);
    } catch (error) {
      if (error && typeof error === "object" && "authenticationFailed" in error && error.authenticationFailed) {
        this.auth.invalidate?.(credentials.accessToken);
        throw new PublicError("Seznam rejected mailbox authorization. Call the tool again to log in. No mailbox operation was performed on this connection.");
      }
      if (this.runtime.diagnostics && !(error instanceof PublicError)) {
        throw new PublicError(`Seznam IMAP failed at ${stage} [${mailFailureCode(error)}]. Diagnostic: firstError=${firstError ?? "NONE"}, lastCommand=${lastCommand}, closed=${closed}, usable=${client.usable}, lastResponse=${lastResponse}, elapsedMs=${Date.now() - startedAt}, errors=${failureEvents.join(",") || "NONE"}. No automatic retry was performed. If this was a write operation, check the mailbox before retrying.`);
      }
      throw error;
    } finally {
      // Closing must never turn a successful write into an apparent failure.
      client.close();
    }
  }

  private write<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writes.then(operation);
    this.writes = next.catch(() => {});
    return next;
  }

  private async specialFolder(client: ImapFlow, type: "Drafts" | "Sent") {
    const override = type === "Drafts" ? this.config.draftsFolder : this.config.sentFolder;
    const folders = await client.list();
    const match = override ? folders.find((f) => f.path === override) : folders.find((f) => f.specialUse === `\\${type}`);
    if (!match || match.flags.has("\\Noselect")) {
      throw new PublicError(`Could not identify ${type}. Use list_folders and configure SEZNAM_${type.toUpperCase()}_FOLDER.`);
    }
    return match.path;
  }

  listFolders() {
    return this.imap(async (client) => ({
      folders: (await client.list()).map((f) => ({ path: f.path, name: f.name, specialUse: f.specialUse, selectable: !f.flags.has("\\Noselect") })),
    }));
  }

  listEmails(page: PageInput, criteria?: SearchInput) {
    return this.imap(async (client) => {
      const lock = await client.getMailboxLock(page.folder, { readOnly: true });
      try {
        const mailbox = currentMailbox(client, page.uidValidity);
        const uidValidity = mailbox.uidValidity.toString();
        let messages: FetchMessageObject[] = [];
        let hasMore = false;
        if (mailbox.exists && page.beforeUid !== 1) {
          if (criteria || page.beforeUid !== undefined) {
            const found = await client.search(searchQuery(criteria ?? {}, page.beforeUid), { uid: true });
            const uids = (found || []).sort((a, b) => b - a);
            hasMore = uids.length > page.limit;
            if (uids.length) messages = await client.fetchAll(uids.slice(0, page.limit), metadataQuery, { uid: true });
          } else {
            const start = Math.max(1, mailbox.exists - page.limit + 1);
            hasMore = start > 1;
            messages = await client.fetchAll(`${start}:${mailbox.exists}`, metadataQuery);
          }
        }
        messages.sort((a, b) => b.uid - a.uid);
        return {
          folder: page.folder, uidValidity,
          messages: messages.map((m) => summary(page.folder, uidValidity, m)),
          nextBeforeUid: hasMore && messages.length ? messages[messages.length - 1]!.uid : null,
          order: "UID descending (mailbox arrival order)",
        };
      } finally { lock.release(); }
    });
  }

  getEmail(ref: MessageRef, maxBodyChars: number) {
    return this.imap(async (client) => {
      const lock = await client.getMailboxLock(ref.folder, { readOnly: true });
      try {
        currentMailbox(client, ref.uidValidity);
        const metadata = await client.fetchOne(ref.uid, metadataQuery, { uid: true });
        if (!metadata) throw new PublicError("Message no longer exists.");
        if (metadata.size === undefined || metadata.size > (this.config.maxMessageBytes ?? MAX_MESSAGE_BYTES)) {
          throw new PublicError("Message exceeds this server's reading limit. Open it in your mail client.");
        }
        const message = await client.fetchOne(ref.uid, { source: true }, { uid: true });
        if (!message || !message.source) throw new PublicError("Message no longer exists.");
        const parsed = await simpleParser(message.source, { skipImageLinks: true, skipTextToHtml: true });
        const text = parsed.text ?? "";
        const html = parsed.html || "";
        return {
          ...summary(ref.folder, ref.uidValidity, metadata),
          text: text.slice(0, maxBodyChars), html: html.slice(0, maxBodyChars),
          bodyTruncated: text.length > maxBodyChars || html.length > maxBodyChars,
          sourceSha256: sourceSha256(message.source),
          attachments: parsed.attachments.map((a, index) => ({ index, filename: a.filename, contentType: a.contentType, size: a.size, contentId: a.contentId })),
        };
      } finally { lock.release(); }
    });
  }

  private async source(client: ImapFlow, ref: MessageRef) {
    currentMailbox(client, ref.uidValidity);
    const meta = await client.fetchOne(ref.uid, { flags: true, size: true }, { uid: true });
    if (!meta) throw new PublicError("Message no longer exists.");
    if (meta.size === undefined || meta.size > (this.config.maxMessageBytes ?? MAX_MESSAGE_BYTES)) throw new PublicError("Message exceeds this server's reading limit.");
    const message = await client.fetchOne(ref.uid, { source: true }, { uid: true });
    if (!message || !message.source) throw new PublicError("Message no longer exists.");
    return { meta, raw: message.source };
  }

  getAttachment(ref: MessageRef, index: number) {
    return this.imap(async (client) => {
      const lock = await client.getMailboxLock(ref.folder, { readOnly: true });
      try {
        const { raw } = await this.source(client, ref);
        const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
        const attachment = parsed.attachments[index];
        if (!attachment) throw new PublicError("Attachment index not found. Read the message again to list attachment indexes.");
        if (attachment.content.length > 64 * 1024) throw new PublicError("Direct MCP attachment limit is 64 KiB.");
        return {
          ref, index, filename: attachment.filename ?? "attachment.bin", contentType: attachment.contentType,
          size: attachment.content.length, sha256: sourceSha256(attachment.content),
          contentBase64: attachment.content.toString("base64"),
        };
      } finally { lock.release(); }
    });
  }

  private checkAttachmentSize(input: MessageInput) {
    const size = (input.attachments ?? []).reduce((sum, a) => sum + Buffer.byteLength(a.contentBase64, "base64"), 0);
    if (size > (this.config.maxAttachmentBytes ?? 5 * 1024 * 1024)) throw new PublicError("Attachments exceed this server's size limit.");
  }

  private async savedSignature(email: string): Promise<Signature | undefined> {
    return this.runtime.getSignature ? this.runtime.getSignature(email) : this.signatures.get(email);
  }

  async getSignature() {
    const { email } = await this.auth.getCredentials();
    const signature = await this.savedSignature(email);
    return { email, signature: signature ?? null, configured: !!signature?.text,
      persistence: this.runtime.getSignature ? "persistent" : "process memory (cleared on restart)" };
  }

  setSignature(signature: Signature) {
    return this.write(async () => {
      const { email } = await this.auth.getCredentials();
      if (this.runtime.setSignature) await this.runtime.setSignature(email, signature);
      else this.signatures.set(email, signature);
      return { email, saved: true, cleared: !signature.text,
        persistence: this.runtime.setSignature ? "persistent" : "process memory (cleared on restart)" };
    });
  }

  extractSignature(ref: MessageRef) {
    return this.imap(async (client, credentials) => {
      const lock = await client.getMailboxLock(ref.folder, { readOnly: true });
      try {
        const { raw } = await this.source(client, ref);
        const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
        if (parsed.from?.value.length !== 1 || parsed.from.value[0]?.address?.toLowerCase() !== credentials.email.toLowerCase()) {
          throw new PublicError("Choose an email sent from your authenticated mailbox to import your own signature.");
        }
        const candidate = signatureCandidate(parsed.text ?? "");
        return { email: credentials.email, ref, sourceSha256: sourceSha256(raw), candidate, saved: false,
          note: "Text-only candidate after a standalone -- line. Review it with the user, then call set_signature only with their approval. Original HTML formatting and images are not imported." };
      } finally { lock.release(); }
    });
  }

  private async prepareMessage(input: MessageInput, credentials: Credentials, defaultSignature = true, existingClient?: ImapFlow): Promise<MessageInput> {
    let message = { ...input };
    let original: OriginalMessage | undefined;
    if (input.replyToMessage || input.forwardMessage) {
      if (input.replyToMessage && input.forwardMessage) throw new PublicError("Choose reply or forward, not both.");
      const forwarding = !!input.forwardMessage;
      if (forwarding && !(input.to.length + input.cc.length + input.bcc.length)) throw new PublicError("Forwarding requires explicit new recipients.");
      const ref = (input.forwardMessage ?? input.replyToMessage)!;
      const readOriginal = async (client: ImapFlow) => {
        const lock = await client.getMailboxLock(ref.folder, { readOnly: true });
        try {
          const { raw } = await this.source(client, ref);
          return simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
        } finally { lock.release(); }
      };
      const parsed = existingClient ? await readOriginal(existingClient) : await this.imap((client) => readOriginal(client));
      const addresses = (value: AddressObject | AddressObject[] | undefined) =>
        (Array.isArray(value) ? value : value ? [value] : []).flatMap((v) => v.value.map((a) => a.address).filter((a): a is string => !!a));
      if (!forwarding && !message.to.length && !message.cc.length && !message.bcc.length) {
        const fromSelf = parsed.from?.value[0]?.address?.toLowerCase() === credentials.email.toLowerCase();
        message.to = addresses(fromSelf ? parsed.to : parsed.replyTo ?? parsed.from);
      }
      const cidMap = new Map<string, string>();
      if (forwarding) {
        if (!message.subject) message.subject = /^(?:fwd|fw)\s*:/i.test(parsed.subject ?? "") ? parsed.subject! : `Fwd: ${parsed.subject ?? ""}`;
        message.inReplyTo = undefined;
        message.references = undefined;
        const copied = [...(input.attachments ?? [])];
        if (input.includeOriginalAttachments !== false) {
          let size = copied.reduce((sum, a) => sum + Buffer.byteLength(a.contentBase64, "base64"), 0);
          if (copied.length + parsed.attachments.length > 20) throw new PublicError("Forward exceeds the 20-part attachment limit. Omit original attachments or use your mail client.");
          for (const [index, attachment] of parsed.attachments.entries()) {
            size += attachment.content.length;
            if (size > (this.config.maxAttachmentBytes ?? 5 * 1024 * 1024)) throw new PublicError("Forward attachments exceed this server's size limit. Omit original attachments or use your mail client.");
            const originalCid = attachment.contentId?.replace(/^<|>$/g, "");
            const inline = input.format !== "text" && !!parsed.html && !!originalCid && attachment.contentType.startsWith("image/");
            const contentId = inline ? `forward-${randomUUID()}` : undefined;
            if (contentId) {
              if (cidMap.has(originalCid!)) throw new PublicError("Original message has duplicate image Content-IDs; omit original attachments or use your mail client.");
              cidMap.set(originalCid!, contentId);
            }
            copied.push({ filename: (attachment.filename ?? `attachment-${index + 1}`).replace(/[\r\n\0/\\]/g, "_").slice(0, 255),
              contentType: attachment.contentType, contentBase64: attachment.content.toString("base64"),
              disposition: inline ? "inline" : "attachment", contentId });
          }
        }
        message.attachments = copied;
      } else {
        if (!message.subject) message.subject = /^re\s*:/i.test(parsed.subject ?? "") ? parsed.subject! : `Re: ${parsed.subject ?? ""}`;
        if (!parsed.messageId) throw new PublicError("Original message has no Message-ID for reply threading. Compose a new message explicitly instead.");
        const prior = parsed.references ? (Array.isArray(parsed.references) ? parsed.references : [parsed.references]) : [];
        message.inReplyTo = parsed.messageId;
        message.references = [...new Set([...prior, parsed.messageId])].slice(-50);
      }
      const display = (value: AddressObject | AddressObject[] | undefined) =>
        (Array.isArray(value) ? value : value ? [value] : []).map((v) => v.text).join(", ");
      original = { from: display(parsed.from), to: display(parsed.to), cc: forwarding ? display(parsed.cc) : undefined,
        subject: parsed.subject ?? "", date: parsed.date?.toISOString() ?? "Unknown", text: parsed.text ?? "",
        forwarded: forwarding, safeHtml: forwarding && parsed.html ? forwardHtml(parsed.html, cidMap) : undefined };
      message = messageSchema.parse(message);
    }
    const signature = (input.includeSignature ?? defaultSignature) ? await this.savedSignature(credentials.email) : undefined;
    this.checkAttachmentSize(message);
    return composeBody(message, signature, original);
  }

  createDraft(input: MessageInput) {
    return this.write(() => this.imap(async (client, credentials) => {
      input = await this.prepareMessage(input, credentials, true, client);
      this.checkAttachmentSize(input);
      const folder = await this.specialFolder(client, "Drafts");
      const messageId = `<${randomUUID()}@${credentials.email.split("@")[1]}>`;
      const raw = await composeMessage(credentials.email, input, messageId, true);
      const result = await client.append(folder, raw, ["\\Draft"]);
      if (!result) throw new PublicError("Draft append failed. Check Drafts before retrying.");
      return { created: true, ref: appendedRef(folder, result), messageId };
    }));
  }

  updateDraft(ref: MessageRef, input: MessageInput) {
    return this.write(() => this.imap(async (client, credentials) => {
      // Full replacement bodies usually already include their signature/history.
      input = await this.prepareMessage(input, credentials, false, client);
      const folder = await this.specialFolder(client, "Drafts");
      if (ref.folder !== folder) throw new PublicError("Only messages in the Drafts folder can be updated.");
      const lock = await client.getMailboxLock(folder);
      try {
        currentMailbox(client, ref.uidValidity);
        if (!client.capabilities.has("UIDPLUS")) throw new PublicError("Safe draft replacement requires UIDPLUS.");
        const old = await client.fetchOne(ref.uid, { flags: true, size: true }, { uid: true });
        if (!old || !old.flags?.has("\\Draft")) throw new PublicError("The message is missing or is not a draft.");
        if (old.size === undefined || old.size > (this.config.maxMessageBytes ?? MAX_MESSAGE_BYTES)) throw new PublicError("Draft exceeds this server's update limit.");
        const source = await client.fetchOne(ref.uid, { source: true }, { uid: true });
        if (!source || !source.source) throw new PublicError("Draft no longer exists.");
        const parsed = await simpleParser(source.source, { skipImageLinks: true, skipTextToHtml: true });
        if (parsed.attachments.length) throw new PublicError("Updating drafts with attachments is not supported; use your mail client to preserve them.");
        const messageId = `<${randomUUID()}@${credentials.email.split("@")[1]}>`;
        const raw = await composeMessage(credentials.email, input, messageId, true);
        const result = await client.append(folder, raw, ["\\Draft"]);
        if (!result) throw new PublicError("Draft replacement append failed. Check Drafts before retrying.");
        const newRef = appendedRef(folder, result);
        let removed = false;
        try { removed = await client.messageDelete(ref.uid, { uid: true }); } catch { /* keep both on failure */ }
        return {
          updated: true, ref: newRef, messageId, originalRemoved: removed,
          ...(!removed ? { warning: "Replacement saved, but the original could not be removed. Both drafts may exist; do not repeat the update." } : {}),
        };
      } finally { lock.release(); }
    }));
  }

  async sendEmail(input: MessageInput, requestId: string): Promise<Record<string, unknown>> {
    if (!(input.to.length + input.cc.length + input.bcc.length) && !input.replyToMessage) throw new PublicError("At least one recipient is required.");
    // Authenticate before caching: starting browser login must not consume the request ID.
    const credentials = await this.auth.getCredentials();
    const hash = createHash("sha256").update(JSON.stringify({ operation: "send_email", email: credentials.email, input })).digest("hex");
    const existing = this.sends.get(requestId);
    if (existing) {
      if (existing.hash !== hash) throw new PublicError("This requestId was already used with different message content.");
      return existing.result;
    }
    if (this.sends.size >= 1000) throw new PublicError("This process has reached its 1000-send deduplication limit. Restart to begin a new session.");
    this.checkAttachmentSize(input);
    const result = this.prepareMessage(input, credentials).then((message) => {
      if (!(message.to.length + message.cc.length + message.bcc.length)) throw new PublicError("At least one recipient is required.");
      return this.deliver(message, credentials);
    });
    this.sends.set(requestId, { hash, result });
    return result;
  }

  async sendDraft(ref: MessageRef, expectedSha256: string, requestId: string): Promise<Record<string, unknown>> {
    const credentials = await this.auth.getCredentials();
    const hash = sourceSha256(Buffer.from(JSON.stringify({ operation: "send_draft", email: credentials.email, ref, expectedSha256 })));
    const existing = this.sends.get(requestId);
    if (existing) {
      if (existing.hash !== hash) throw new PublicError("This requestId was already used with different message content.");
      return existing.result;
    }
    if (this.sends.size >= 1000) throw new PublicError("This process has reached its 1000-send deduplication limit.");
    const key = JSON.stringify({ email: credentials.email, ref });
    const result = this.write(async () => {
      // Also suppress a second send of this draft under a different request ID.
      const previous = this.draftSends.get(key);
      if (previous) return previous;
      return this.imap(async (client, currentCredentials) => {
        if (currentCredentials.email !== credentials.email) throw new PublicError("Mailbox identity changed. Read the draft again.");
        const folder = await this.specialFolder(client, "Drafts");
        if (ref.folder !== folder) throw new PublicError("Only messages in Drafts can be sent with send_draft.");
        const lock = await client.getMailboxLock(folder);
        try {
          if (!client.capabilities.has("UIDPLUS")) throw new PublicError("Safe draft cleanup requires UIDPLUS.");
          const { meta, raw } = await this.source(client, ref);
          if (!meta.flags?.has("\\Draft")) throw new PublicError("Message is not a draft.");
          if (sourceSha256(raw) !== expectedSha256) throw new PublicError("Draft changed since it was read. Read it again and review before sending.");
          const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
          const from = parsed.from?.value;
          if (from?.length !== 1 || from[0]?.address?.toLowerCase() !== credentials.email.toLowerCase()) {
            throw new PublicError("Draft From must be the authenticated mailbox.");
          }
          const addresses = (value: AddressObject | AddressObject[] | undefined) =>
            (Array.isArray(value) ? value : value ? [value] : []).flatMap((v) => v.value.map((a) => a.address ?? ""));
          const recipients = [...addresses(parsed.to), ...addresses(parsed.cc), ...addresses(parsed.bcc)];
          if (!recipients.length || recipients.length > 100 || recipients.some((a) => !/^[^\s<>@]+@[^\s<>@]+$/.test(a))) {
            throw new PublicError("Draft must contain 1–100 valid recipients.");
          }
          const publicRaw = withoutBcc(raw);
          const attempt = (async () => {
            const delivered = await this.submit(publicRaw, raw, recipients, currentCredentials, parsed.messageId ?? null);
            let removed = false;
            let warning: string | undefined;
            if ((delivered.rejected as unknown[]).length) {
              warning = "Some recipients were rejected. Draft retained; do not resend to accepted recipients.";
            } else {
              try {
                const current = await this.source(client, ref);
                if (sourceSha256(current.raw) === expectedSha256) removed = await client.messageDelete(ref.uid, { uid: true });
                if (!removed) warning = "Email submitted, but draft changed or cleanup failed. Draft retained; do not send again.";
              } catch {
                warning = "Email submitted, but draft cleanup could not be confirmed. Do not send again.";
              }
            }
            return { ...delivered, draftRemoved: removed, ...(warning ? { draftWarning: warning } : {}) };
          })();
          this.draftSends.set(key, attempt);
          return await attempt;
        } finally { lock.release(); }
      });
    });
    this.sends.set(requestId, { hash, result });
    return result;
  }

  private async deliver(input: MessageInput, credentials: Credentials): Promise<Record<string, unknown>> {
    const messageId = `<${randomUUID()}@${credentials.email.split("@")[1]}>`;
    const raw = await composeMessage(credentials.email, input, messageId, false);
    const copy = await composeMessage(credentials.email, input, messageId, true);
    return this.submit(raw, copy, [...input.to, ...input.cc, ...input.bcc], credentials, messageId);
  }

  private async submit(raw: Buffer, copy: Buffer, recipients: string[], credentials: Credentials, messageId: string | null): Promise<Record<string, unknown>> {
    const transport = nodemailer.createTransport({
      host: "smtp.seznam.cz", port: 465, secure: true,
      auth: { type: "OAuth2", user: credentials.email, accessToken: credentials.accessToken },
      connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
      logger: false, debug: false, disableFileAccess: true, disableUrlAccess: true,
      ...(this.runtime.workersSmtp ? { getSocket: smtpSocket } : {}),
    });
    let info;
    try {
      info = await transport.sendMail({
        envelope: { from: credentials.email, to: recipients }, raw,
      });
    } finally { transport.close(); }
    const result: Record<string, unknown> = {
      submitted: true, messageId, accepted: info.accepted, rejected: info.rejected,
      note: "SMTP acceptance is not a guarantee of final delivery. Do not resend to accepted recipients.",
    };
    if (this.config.sentCopyMode === "append") {
      try {
        result.sentCopy = await this.imap(async (client) => {
          const folder = await this.specialFolder(client, "Sent");
          // The private Sent copy retains Bcc; the SMTP message above does not.
          const appended = await client.append(folder, copy, ["\\Seen"]);
          if (!appended) throw new Error("Append failed");
          return { saved: true, ref: appendedRef(folder, appended) };
        });
      } catch {
        result.sentCopy = { saved: false };
        result.warning = "Email was submitted, but saving the Sent copy failed. Do not send again.";
      }
    } else {
      result.sentCopy = { managedBy: "server", verified: false };
    }
    return result;
  }
}
