import { HostedMailbox, type Session } from "./mailbox-service.js";
import type { Env } from "./types.js";

/** Cloudflare adapter: route by stable identity, then serialize all work in that object. */
export class Mailbox {
  private readonly mailbox: HostedMailbox;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(state: DurableObjectState, env: Env) {
    this.mailbox = new HostedMailbox(state.storage, state.id.toString(), {
      tokenKey: env.TOKEN_KEY, origin: env.PUBLIC_ORIGIN, clientId: env.SEZNAM_CLIENT_ID, workersSockets: true,
    });
    // One-time retirement of encrypted temporary files; preserve all account/send state.
    void state.blockConcurrencyWhile(async () => {
      if (await state.storage.get("downloadsRetired")) return;
      const files = await state.storage.list({ prefix: "download:" });
      for (const key of files.keys()) await state.storage.delete(key);
      await state.storage.deleteAlarm();
      await state.storage.put("downloadsRetired", true);
    });
  }

  fetch(request: Request): Promise<Response> {
    const job = this.queue.then(async () => {
      const path = new URL(request.url).pathname;
      if (path === "/init" && request.method === "POST") {
        await this.mailbox.link(await request.json() as Session);
        return Response.json({ connected: true });
      }
      if (path === "/mcp") return this.mailbox.handleMcp(request);
      return new Response("Not found", { status: 404 });
    });
    this.queue = job.catch(() => {});
    return job;
  }
}
