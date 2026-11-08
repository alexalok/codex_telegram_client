import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { Sync } from "../src/sync/index.js";
import { Inputs } from "../src/turns/input.js";
import { Voice } from "../src/voice/index.js";
import { harness } from "./helpers/harness.js";

test("S9_voice_transcript_is_italic_before_start_and_audio_is_not_model_input", async () => {
  const h = await harness();
  let body = "";
  const endpoint = createServer(async (req, res) => {
    for await (const chunk of req) body += String(chunk);
    res.end(JSON.stringify({ text: "Hello from voice" }));
  });
  await new Promise<void>((r) => endpoint.listen(0, "127.0.0.1", r));
  const addr = endpoint.address();
  assert.ok(addr && typeof addr !== "string");
  try {
    h.config.voice.base_url = `http://127.0.0.1:${addr.port}`;
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    const voice = new Voice(h.config.voice);
    input.transcribe = (bytes, media, isVoice) =>
      voice.transcribe(bytes, media, isVoice);
    h.api.download = async () => new Uint8Array([1, 2, 3]);
    const update = {
      update_id: 1,
      message: {
        message_id: 1,
        message_thread_id: 40,
        date: 1,
        chat: { id: -100 },
        from: { id: 7 },
        voice: { file_id: "voice" },
      },
    };
    h.store.journal([update]);
    await input.accept(update);
    assert.match(body, /filename="voice.ogg"/);
    assert.match(body, /audio\/ogg/);
    assert.equal(
      h.botCalls.find((c) => c.method === "sendMessage")?.params.text,
      "<i>Hello from voice</i>",
    );
    assert.deepEqual(
      h.calls.find((c) => c.method === "turn/start")?.params.input,
      [{ type: "text", text: "Hello from voice", text_elements: [] }],
    );
  } finally {
    await h.close();
    await new Promise<void>((r) => endpoint.close(() => r()));
  }
});
