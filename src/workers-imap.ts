import { ImapFlow } from "imapflow";

/**
 * ImapFlow 1.7.8's reader ignores readable events while its async reader is running.
 * workerd can emit the next readable event before that reader's finally clears its
 * guard. Recheck buffered input when the reader finishes so it cannot strand data.
 * This adapter touches internals; keep the synthetic workerd probe when upgrading.
 */
export class WorkersImapFlow extends ImapFlow {
  setEventHandlers() {
    const client = this as unknown as {
      reading: boolean;
      streamer: { readableLength: number; destroyed: boolean; on(event: string, listener: () => void): void };
      socketReadable: () => void;
      reader(): Promise<void>;
      emitError(error: unknown): void;
    };
    client.socketReadable = () => {
      if (client.reading || client.streamer.destroyed) return;
      client.reading = true;
      void client.reader().catch((error) => client.emitError(error)).finally(() => {
        client.reading = false;
        if (!client.streamer.destroyed && client.streamer.readableLength > 0) client.socketReadable();
      });
    };
    client.streamer.on("readable", client.socketReadable);
  }
}
