import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { WorkersImapFlow } from "../src/workers-imap.js";

test("Workers reader drains data whose readable event arrived while the reader was busy", async () => {
  const streamer = Object.assign(new EventEmitter(), { readableLength: 0, destroyed: false });
  let reads = 0;
  let active = 0;
  let maxActive = 0;
  const client = {
    reading: false, streamer, socketReadable: () => {},
    async reader() {
      active++; maxActive = Math.max(maxActive, active); reads++;
      streamer.readableLength = 0;
      if (reads === 1) {
        await Promise.resolve();
        streamer.readableLength = 1;
        streamer.emit("readable");
      }
      active--;
    },
    emitError(error: unknown) { throw error; },
  };
  WorkersImapFlow.prototype.setEventHandlers.call(client as unknown as WorkersImapFlow);
  streamer.emit("readable");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.equal(maxActive, 1);
  assert.equal(client.reading, false);
  streamer.destroyed = true;
  streamer.emit("readable");
  assert.equal(reads, 2);
});
