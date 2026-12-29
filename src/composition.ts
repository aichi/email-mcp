import type { MessageInput, Signature } from "./schemas.js";
import { PublicError } from "./errors.js";
import { convert } from "html-to-text";
import { Parser } from "htmlparser2";

export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
export function textHtml(text: string): string {
  return `<div style="white-space:pre-wrap;font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${escapeHtml(text)}</div>`;
}

/** Insert before a supplied document's closing body; also supports an HTML fragment. */
function appendHtml(html: string, addition: string): string {
  const body = html.search(/<\/body\s*>/i);
  return body < 0 ? html + addition : html.slice(0, body) + addition + html.slice(body);
}

export interface OriginalMessage {
  text: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  cc?: string;
  forwarded?: boolean;
  safeHtml?: string;
}

/** Reconstruct a deliberately small HTML subset, discarding every original attribute.
 * Only locally copied CID images and http(s)/mailto links are reintroduced.
 */
export function forwardHtml(source: string, cidMap: Map<string, string>): string {
  const tags = new Set(["p", "div", "span", "br", "hr", "strong", "b", "em", "i", "u", "s", "blockquote", "pre", "code", "ul", "ol", "li", "table", "tbody", "thead", "tfoot", "tr", "td", "th", "h1", "h2", "h3", "h4", "a"]);
  const voids = new Set(["br", "hr"]);
  const discard = new Set(["script", "style", "iframe", "object", "embed", "svg", "math", "form", "textarea", "head", "template"]);
  let output = "";
  let suppressed = 0;
  const stack: Array<{ tag: string; emitted: boolean; suppress: boolean }> = [];
  const parser = new Parser({
    onopentag(tag, attrs) {
      const suppress = discard.has(tag);
      const hidden = suppressed > 0 || suppress;
      if (suppress) suppressed++;
      const emitted = !hidden && tags.has(tag);
      stack.push({ tag, emitted, suppress });
      if (hidden) return;
      if (tag === "img") {
        const src = attrs.src ?? "";
        const cid = src.startsWith("cid:") ? cidMap.get(src.slice(4)) : undefined;
        if (cid) output += `<img src="cid:${escapeHtml(cid)}" alt="${escapeHtml((attrs.alt ?? "").slice(0, 1000))}">`;
        return;
      }
      if (!emitted) return;
      let link = "";
      if (tag === "a" && attrs.href) {
        try {
          const url = new URL(attrs.href);
          if (["https:", "http:", "mailto:"].includes(url.protocol) && !url.username && !url.password) link = ` href="${escapeHtml(url.href)}" rel="noreferrer noopener"`;
        } catch { /* discard non-absolute and unsafe links */ }
      }
      output += `<${tag}${link}>`;
    },
    ontext(text) { if (!suppressed) output += escapeHtml(text); },
    onclosetag() {
      const entry = stack.pop();
      if (!entry) return;
      if (entry.emitted && !voids.has(entry.tag)) output += `</${entry.tag}>`;
      if (entry.suppress) suppressed--;
    },
  }, { decodeEntities: true });
  parser.end(source);
  return output;
}

/** Original content is escaped plain text, never active HTML or remote images. */
export function composeBody(input: MessageInput, signature?: Signature, original?: OriginalMessage): MessageInput {
  if (input.format === "text" && input.html && !input.text) throw new PublicError("Plain-text email requires a text body; provide the user's message in text.");
  let text = input.text || (input.html ? convert(input.html, { wordwrap: false, selectors: [{ selector: "img", format: "skip" }] }) : "");
  let html = input.format === "text" ? undefined : input.html || textHtml(text);
  if (signature?.text) {
    text += `${text ? "\n\n" : ""}-- \n${signature.text}`;
    if (html !== undefined) html = appendHtml(html, `<div data-email-mcp-signature="true" style="margin-top:24px"><div>-- </div>${textHtml(signature.text)}</div>`);
  }
  if (original && (original.forwarded || input.quoteOriginal !== false)) {
    const label = original.forwarded ? "Forwarded message" : "Original message";
    const headers = `From: ${original.from}\nDate: ${original.date}\nTo: ${original.to}${original.cc ? `\nCc: ${original.cc}` : ""}\nSubject: ${original.subject}`;
    const quoted = original.text.replace(/\r\n?/g, "\n").split("\n").map((line) => `> ${line}`).join("\n");
    text += `\n\n-------- ${label} --------\n${headers}\n\n${quoted}`;
    if (html !== undefined) html = appendHtml(html, `<div data-email-mcp-quote="true" style="margin-top:24px"><hr><p><strong>${label}</strong></p>${textHtml(headers)}<blockquote style="margin:12px 0 0 0;padding-left:12px;border-left:3px solid #ccc">${original.forwarded && original.safeHtml ? original.safeHtml : textHtml(original.text)}</blockquote></div>`);
  }
  return { ...input, text, html };
}

/** Conservative preview extraction: ambiguity is an error, not an inferred signature. */
export function signatureCandidate(text: string): Signature {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const separators = lines.flatMap((line, index) => /^--[ \t]*$/.test(line) ? [index] : []);
  if (separators.length !== 1) throw new PublicError(separators.length ? "Several signature separators were found. Choose an original sent email without reply history, or supply the signature text yourself." : "No standalone -- signature separator found. Choose another email or supply the signature text yourself.");
  const candidate = lines.slice(separators[0]! + 1).join("\n").trim();
  if (!candidate) throw new PublicError("The signature separator has no text after it.");
  if (candidate.length > 10_000) throw new PublicError("Signature candidate is too long. Choose an email without quoted history.");
  if (/^\s*>|^-{3,}.*(?:original|forwarded)|^On .+wrote:|^Dne .+(?:napsal|napsala)|^From:|^Od:/im.test(candidate)) {
    throw new PublicError("The signature candidate appears to contain quoted mail history. Choose an original sent email or provide the signature text yourself.");
  }
  return { text: candidate };
}
