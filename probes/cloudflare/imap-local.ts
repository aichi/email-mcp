// Local workerd-only synthetic IMAP reproduction. Never deploy this entrypoint.
import { WorkersImapFlow as ImapFlow } from "../../src/workers-imap.js";

export default {
  async fetch() {
    const client = new ImapFlow({ host: "127.0.0.1", port: 11430, secure: false, doSTARTTLS: false,
      auth: { user: "synthetic", pass: "synthetic" }, disableCompression: true, disableAutoEnable: true,
      disableAutoIdle: true, logger: false, socketTimeout: 3000 });
    client.on("error", () => {});
    try {
      await client.connect();
      const folders = await client.list();
      const lock = await client.getMailboxLock("INBOX", { readOnly: true });
      try { return Response.json({ folders: folders.map((f) => f.path), examined: !!client.mailbox, exists: client.mailbox && client.mailbox.exists }); }
      finally { lock.release(); }
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 500 });
    } finally { client.close(); }
  },
};
