import { z } from "zod";

const header = z.string().max(998).refine((s) => !/[\r\n\0]/.test(s), "Header must be a single line");
const email = z.string().max(254).email().refine((s) => !/[\r\n\0]/.test(s));
export const folderSchema = z.string().min(1).max(1024).refine((s) => !/[\r\n\0]/.test(s));
export const messageRefSchema = z.object({
  folder: folderSchema,
  uidValidity: z.string().regex(/^[1-9]\d*$/),
  uid: z.number().int().min(1).max(4294967295),
}).strict();
export type MessageRef = z.infer<typeof messageRefSchema>;

export const signatureSchema = z.object({
  text: z.string().max(10_000).describe("User-approved signature text. Empty text clears the signature. Plain text is safely formatted as HTML in formatted emails."),
}).strict();
export type Signature = z.infer<typeof signatureSchema>;

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const contentIdSchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9._@-]+$/);
export const attachmentSchema = z.object({
  filename: z.string().min(1).max(255).refine((s) => !/[\r\n\0/\\]/.test(s), "Use a filename, not a path"),
  contentType: z.string().max(127).regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/),
  contentBase64: z.string().min(4).max(4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3))
    // Avoid a repeated-group regex: V8 can exhaust its stack on multi-MiB input.
    .refine((s) => s.length % 4 === 0 && !/[^A-Za-z0-9+/=]/.test(s), "Use base64")
    .refine((s) => Buffer.from(s, "base64").toString("base64") === s, "Use canonical base64"),
  disposition: z.enum(["inline", "attachment"]).optional(),
  contentId: contentIdSchema.optional()
    .describe("Optional inline image ID; reference it in HTML as cid:<contentId>"),
}).strict();

export const messageSchema = z.object({
  to: z.array(email).max(100).default([]),
  cc: z.array(email).max(100).default([]),
  bcc: z.array(email).max(100).default([]),
  subject: header.default(""),
  text: z.string().max(1_000_000).default(""),
  html: z.string().max(1_000_000).optional(),
  format: z.enum(["html", "text"]).optional().describe("Default html: formatted email with a plain-text fallback. Use text only when the user explicitly requests plain text."),
  replyToMessage: messageRefSchema.optional().describe("Original message reference when replying. Server supplies reply headers and quoted history; do not include that history in the new body."),
  forwardMessage: messageRefSchema.optional().describe("Original message to forward. Supply new recipients explicitly and only your introduction in the body. Server includes labeled original content and attachments by default."),
  includeOriginalAttachments: z.boolean().optional().describe("Default true for forwards. Set false to omit original attachments and inline images."),
  quoteOriginal: z.boolean().optional().describe("Default true with replyToMessage; false only if the user asks to omit original message history."),
  includeSignature: z.boolean().optional().describe("Default true for new drafts/direct sends, false for replacing an existing draft. Do not manually copy a saved signature into the body."),
  inReplyTo: header.optional(),
  references: z.array(header).max(50).optional(),
  attachments: z.array(attachmentSchema).max(20).optional(),
}).strict().refine((m) => !(m.replyToMessage && m.forwardMessage), "Choose replyToMessage or forwardMessage, not both")
  .refine((m) => !m.forwardMessage || m.to.length + m.cc.length + m.bcc.length > 0, "Forwarding requires explicit new recipients")
  .refine((m) => m.to.length + m.cc.length + m.bcc.length <= 100, "Maximum 100 recipients")
  .refine((m) => (m.attachments ?? []).reduce((size, a) => size + Buffer.byteLength(a.contentBase64, "base64"), 0) <= MAX_ATTACHMENT_BYTES,
    "Attachments must total at most 5 MiB");
export type MessageInput = z.infer<typeof messageSchema>;

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => {
  const parsed = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === s;
}, "Use a valid YYYY-MM-DD date");
export const searchSchema = z.object({
  from: header.optional(),
  to: header.optional(),
  subject: header.optional(),
  text: z.string().min(1).max(2000).optional(),
  since: date.optional().describe("Received on or after this date"),
  before: date.optional().describe("Received before this date (exclusive)"),
  unread: z.boolean().optional(),
}).strict();
export type SearchInput = z.infer<typeof searchSchema>;
export const pageSchema = {
  folder: folderSchema.default("INBOX"),
  limit: z.number().int().min(1).max(100).default(20),
  beforeUid: z.number().int().min(1).max(4294967295).optional()
    .describe("Pagination: return UIDs lower than this value"),
  uidValidity: z.string().regex(/^[1-9]\d*$/).optional()
    .describe("Pass the previous page's UIDVALIDITY when paginating"),
};
export type PageInput = z.infer<z.ZodObject<typeof pageSchema>>;
