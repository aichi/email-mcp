// Synthetic, bounded evaluation only. No mailbox tokens, AUTH, or email submission.
import { connect } from "node:tls";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { simpleParser } from "mailparser";
import { composeMessage } from "../../src/mail.js";
import { messageSchema } from "../../src/schemas.js";

interface Env { PROBE_KEY: string }

async function greeting(host: string, port: number) {
  return new Promise<string>((resolve, reject) => {
    const socket = connect({ host, port, servername: host, rejectUnauthorized: true });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("Greeting timeout")); }, 10_000);
    socket.once("error", (error) => { clearTimeout(timer); socket.destroy(); reject(error); });
    socket.once("data", (data) => { clearTimeout(timer); socket.destroy(); resolve(data.toString().slice(0, 512)); });
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.PROBE_KEY || request.headers.get("Authorization") !== `Bearer ${env.PROBE_KEY}`) {
      return new Response("Unauthorized", { status: 401 });
    }
    const url = new URL(request.url);
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    try {
      if (url.pathname === "/network") {
        const stage = url.searchParams.get("stage");
        if (stage === "imap-tls") return Response.json({ greeting: await greeting("imap.seznam.cz", 993) });
        if (stage === "smtp-tls") return Response.json({ greeting: await greeting("smtp.seznam.cz", 465) });
        if (stage === "nodemailer-socket") {
          // Keep TLS verification/SNI; bypass only Nodemailer's DNS/socket setup.
          let socket: ReturnType<typeof connect> | undefined;
          const transport = nodemailer.createTransport({
            host: "smtp.seznam.cz", port: 465, secure: true,
            connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 10_000,
            logger: false, debug: false,
            getSocket(_options: unknown, callback: (error: Error | null, options?: object) => void) {
              socket = connect({ host: "smtp.seznam.cz", port: 465, servername: "smtp.seznam.cz", rejectUnauthorized: true });
              const timer = setTimeout(() => { socket?.destroy(); callback(new Error("TLS setup timeout")); }, 10_000);
              const failed = (error: Error) => { clearTimeout(timer); callback(error); };
              socket.once("error", failed);
              socket.once("secureConnect", () => {
                clearTimeout(timer);
                socket!.removeListener("error", failed);
                callback(null, { connection: socket, secured: true });
              });
            },
          });
          try { return Response.json({ verified: await transport.verify(), authenticated: false, customTlsSocket: true }); }
          finally { transport.close(); socket?.destroy(); }
        }
        if (stage === "nodemailer") {
          const transport = nodemailer.createTransport({ host: "smtp.seznam.cz", port: 465, secure: true,
            connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 10_000, logger: false, debug: false });
          try { return Response.json({ verified: await transport.verify(), authenticated: false }); }
          finally { transport.close(); }
        }
        // No authentication or messages: just the public TLS greeting.
        const imap = stage ? "Skipped" : await greeting("imap.seznam.cz", 993);
        const smtp = stage ? "Skipped" : await greeting("smtp.seznam.cz", 465);
        const client = new ImapFlow({ host: "imap.seznam.cz", port: 993, secure: true, logger: false, disableAutoIdle: true });
        client.on("error", () => {});
        let capabilities: string[];
        let imapResult = "Connected";
        try { await client.connect(); }
        catch (error) {
          // Expected with deliberately absent credentials, after capability negotiation.
          if (!(error instanceof Error) || error.message !== "Please configure the login") throw error;
          imapResult = "Reached login stage; credentials deliberately omitted";
        }
        finally { client.close(); }
        capabilities = [...client.capabilities.keys()];
        if (stage === "imapflow") return Response.json({ imapResult, capabilities });
        const transport = nodemailer.createTransport({ host: "smtp.seznam.cz", port: 465, secure: true,
          connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 10_000, logger: false, debug: false });
        let smtpVerified;
        try { smtpVerified = await transport.verify(); } finally { transport.close(); }
        return Response.json({ imap, smtp, imapResult, capabilities, smtpVerified, authenticated: false });
      }
      if (url.pathname === "/mime") {
        const kib = Number(url.searchParams.get("kib") ?? "0");
        if (![0, 64, 1024, 5120].includes(kib)) return new Response("Allowed kib: 0, 64, 1024, 5120", { status: 400 });
        const message = messageSchema.parse({
          to: ["recipient@example.com"], subject: "Český MIME test", text: "Příliš žluťoučký kůň.",
          html: "<p>Příliš <strong>žluťoučký</strong> kůň.</p>",
          attachments: kib ? [{ filename: "synthetic.bin", contentType: "application/octet-stream",
            contentBase64: Buffer.alloc(kib * 1024, 0x61).toString("base64") }] : [],
        });
        const raw = await composeMessage("sender@example.com", message, "<probe@example.com>", false);
        const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
        return Response.json({ kib, mimeBytes: raw.length, subject: parsed.subject,
          attachmentBytes: parsed.attachments.reduce((sum, a) => sum + a.content.length, 0),
          note: "Use Workers invocation cpuTime; wall-clock timers inside Workers are not CPU measurements." });
      }
      return Response.json({ routes: ["/network", "/mime?kib=0", "/mime?kib=64", "/mime?kib=1024", "/mime?kib=5120"] });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
    }
  },
};
