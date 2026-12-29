// Diagnostic on this machine's Node runtime, not a Cloudflare CPU measurement.
import { composeMessage } from "../../src/mail.js";
import { messageSchema } from "../../src/schemas.js";
import { simpleParser } from "mailparser";

for (const kib of [0, 64, 1024, 5120]) {
  const samples = [];
  for (let iteration = 0; iteration < 4; iteration++) {
    const begin = process.cpuUsage();
    const message = messageSchema.parse({
      to: ["recipient@example.com"], subject: "Český MIME test", text: "Příliš žluťoučký kůň.",
      html: "<p>Příliš <strong>žluťoučký</strong> kůň.</p>",
      attachments: kib ? [{ filename: "synthetic.bin", contentType: "application/octet-stream",
        contentBase64: Buffer.alloc(kib * 1024, 0x61).toString("base64") }] : [],
    });
    const raw = await composeMessage("sender@example.com", message, "<probe@example.com>", false);
    const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
    if ((parsed.attachments[0]?.content.length ?? 0) !== kib * 1024) throw new Error("Attachment mismatch");
    const cpu = process.cpuUsage(begin);
    samples.push({ cpuMs: (cpu.user + cpu.system) / 1000, mimeBytes: raw.length });
  }
  console.log(JSON.stringify({ runtime: "Node.js on local Pi; NOT Cloudflare", kib, samples }));
}
