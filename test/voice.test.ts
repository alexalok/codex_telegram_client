import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { stripHtml } from "../src/render/index.js";
import { Sync } from "../src/sync/index.js";
import { Inputs } from "../src/turns/input.js";
import { Voice } from "../src/voice/index.js";
import { harness } from "./helpers/harness.js";

test("S9_voice_transcript_is_italic_before_start_and_audio_is_not_model_input", async () => {
  const h = await harness();
  let body = "";
  let authorization: string | undefined;
  const endpoint = createServer(async (req, res) => {
    authorization = req.headers.authorization;
    for await (const chunk of req) body += String(chunk);
    res.end(JSON.stringify({ text: "Hello from voice" }));
  });
  await new Promise<void>((r) => endpoint.listen(0, "127.0.0.1", r));
  const addr = endpoint.address();
  assert.ok(addr && typeof addr !== "string");
  try {
    h.config.voice.base_url = `http://127.0.0.1:${addr.port}`;
    h.config.voice.api_key = "voice-test-key";
    h.config.voice.language = "en";
    h.config.voice.model = "gpt-4o-transcribe";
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
        is_topic_message: true,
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
    assert.match(body, /name="model"\r\n\r\ngpt-4o-transcribe/);
    assert.match(body, /name="language"\r\n\r\nen/);
    assert.equal(authorization, "Bearer voice-test-key");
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

test("S9_long_transcript_display_is_bounded_and_model_receives_full_text", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    const transcript = "Long 🐈 <voice> & text. ".repeat(1000);
    input.transcribe = async () => transcript;
    h.api.download = async () => new Uint8Array([1]);
    const update = {
      update_id: 1,
      message: {
        message_id: 1,
        is_topic_message: true,
        message_thread_id: 40,
        date: 1,
        chat: { id: -100 },
        from: { id: 7 },
        voice: { file_id: "voice" },
      },
    };
    h.store.journal([update]);
    await input.accept(update);
    const display = h.botCalls.find((c) => c.method === "sendMessage");
    assert.ok(display);
    assert.ok(stripHtml(String(display.params.text)).length <= 4096);
    assert.equal(
      (
        h.calls.find((c) => c.method === "turn/start")?.params.input as {
          text: string;
        }[]
      )[0]?.text,
      transcript,
    );
  } finally {
    await h.close();
  }
});

test("S9_download_and_transcription_limits_apply_at_their_boundaries", async () => {
  const h = await harness();
  try {
    await assert.rejects(
      h.api.download("large", 20 * 1024 * 1024 + 1),
      /20 MB/,
    );
    const voice = new Voice(h.config.voice);
    await assert.rejects(
      voice.transcribe(new Uint8Array(25000001), { file_id: "large" }, true),
      /25,000,000/,
    );
  } finally {
    await h.close();
  }
});
