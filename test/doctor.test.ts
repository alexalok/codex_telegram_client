import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { doctor } from "../src/doctor.js";
import { harness } from "./helpers/harness.js";

type Options = {
  chat?: object;
  member?: object;
  anonymous?: boolean;
  icons?: string[];
  webhook?: string;
  userStatus?: string;
  missingUser?: boolean;
};
async function setup(options: Options = {}) {
  const h = await harness();
  h.config.voice.enabled = false;
  h.setBotHandler((method, params) => {
    if (method === "getWebhookInfo") return { url: options.webhook ?? "" };
    if (
      method === "getChatMember" &&
      params.user_id !== 90 &&
      options.missingUser
    )
      throw Error("Bad Request: user not found");
    if (method === "getMe") return { id: 90, username: "test_bot" };
    if (method === "getChat")
      return options.chat ?? { type: "supergroup", is_forum: true };
    if (method === "getChatMember")
      return params.user_id === 90
        ? (options.member ?? {
            status: "administrator",
            can_manage_topics: true,
            can_delete_messages: true,
          })
        : {
            status: options.userStatus ?? "member",
            is_anonymous: options.anonymous ?? false,
          };
    if (method === "getForumTopicIconStickers")
      return (options.icons ?? []).map((custom_emoji_id) => ({
        custom_emoji_id,
      }));
    throw Error(`Unexpected diagnostic call ${method}`);
  });
  return h;
}
test("doctor connects fake daemon and checks forum permissions without posting", async () => {
  const h = await setup();
  try {
    h.client.close();
    const report = await doctor(h.config, h.client, h.api);
    assert.equal(h.client.connected, true);
    assert.deepEqual(
      report.filter((line) => !line.startsWith("Warning:")),
      [
        "Codex daemon connected",
        "Telegram bot @test_bot has required topic permissions",
      ],
    );
    assert.deepEqual(
      h.botCalls.map((c) => c.method),
      [
        "getMe",
        "getWebhookInfo",
        "getChat",
        "getChatMember",
        "getChatMember",
        "getChatMember",
      ],
    );
    assert.deepEqual(
      h.botCalls
        .filter((c) => c.method === "getChatMember")
        .map((c) => c.params.user_id),
      [90, 7, 8],
    );
  } finally {
    await h.close();
  }
});
test("doctor rejects non-forums and each missing administrator permission", async () => {
  for (const options of [
    { chat: { type: "group", is_forum: true } },
    { chat: { type: "supergroup", is_forum: false } },
    {
      member: {
        status: "member",
        can_manage_topics: true,
        can_delete_messages: true,
      },
    },
    {
      member: {
        status: "administrator",
        can_manage_topics: false,
        can_delete_messages: true,
      },
    },
    {
      member: {
        status: "administrator",
        can_manage_topics: true,
        can_delete_messages: false,
      },
    },
  ]) {
    const h = await setup(options);
    try {
      await assert.rejects(
        doctor(h.config, h.client, h.api),
        /Topics enabled|administrator rights/,
      );
    } finally {
      await h.close();
    }
  }
});
test("doctor warns for anonymous users and validates configured icon IDs", async () => {
  const h = await setup({ anonymous: true, icons: ["valid-icon"] });
  try {
    h.config.telegram.icons.running = "valid-icon";
    const report = await doctor(h.config, h.client, h.api);
    assert.ok(
      report.some((m) => m.includes("allowed user 7 posts anonymously")),
    );
    h.config.telegram.icons.waiting = "missing-icon";
    await assert.rejects(
      doctor(h.config, h.client, h.api),
      /Unknown forum icon missing-icon/,
    );
  } finally {
    await h.close();
  }
});
test("doctor probes voice with real multipart silent WAV and propagates endpoint failure", async () => {
  const h = await setup();
  const requests: {
    path: string | undefined;
    auth: string | undefined;
    body: Buffer;
  }[] = [];
  let fail = false;
  const endpoint = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      path: req.url,
      auth: req.headers.authorization,
      body: Buffer.concat(chunks),
    });
    res.statusCode = fail ? 503 : 200;
    res.end(JSON.stringify({ text: "" }));
  });
  await new Promise<void>((r) => endpoint.listen(0, "127.0.0.1", r));
  const address = endpoint.address();
  assert.ok(address && typeof address !== "string");
  try {
    h.config.voice.enabled = true;
    h.config.voice.base_url = `http://127.0.0.1:${address.port}/v1`;
    h.config.voice.api_key = "fake-voice-key";
    const report = await doctor(h.config, h.client, h.api);
    assert.ok(
      report.includes("Voice endpoint accepts a one-second silent WAV"),
    );
    const request = requests[0];
    assert.ok(request);
    assert.equal(request.path, "/v1/audio/transcriptions");
    assert.equal(request.auth, "Bearer fake-voice-key");
    assert.match(request.body.toString(), /filename="silence.wav"/);
    assert.match(request.body.toString(), /Content-Type: audio\/wav/);
    const offset = request.body.indexOf("RIFF");
    assert.ok(offset > 0);
    const wav = request.body.subarray(offset, offset + 32044);
    assert.equal(wav.readUInt32LE(4), 32036);
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.equal(wav.readUInt32LE(40), 32000);
    assert.ok(wav.subarray(44).every((byte) => byte === 0));
    fail = true;
    await assert.rejects(
      doctor(h.config, h.client, h.api),
      /Voice transcription failed \(HTTP 503\)/,
    );
  } finally {
    await h.close();
    await new Promise<void>((r) => endpoint.close(() => r()));
  }
});

test("doctor reports a configured webhook with manual deletion instructions only", async () => {
  const h = await setup({
    webhook: "https://example.test/private-webhook-secret",
  });
  try {
    await assert.rejects(doctor(h.config, h.client, h.api), (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /webhook.*deleteWebhook/i);
      assert.match(error.message, /drop_pending_updates=false/);
      assert.doesNotMatch(error.message, /private-webhook-secret/);
      return true;
    });
    assert.ok(h.botCalls.some((call) => call.method === "getWebhookInfo"));
    assert.ok(h.botCalls.every((call) => call.method !== "deleteWebhook"));
  } finally {
    await h.close();
  }
});
test("doctor identifies missing and departed allowed users", async () => {
  for (const options of [
    { missingUser: true },
    { userStatus: "left" },
    { userStatus: "kicked" },
  ]) {
    const h = await setup(options);
    try {
      await assert.rejects(doctor(h.config, h.client, h.api), (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /allowed user 7/i);
        assert.match(error.message, /group/);
        if (options.userStatus)
          assert.ok(error.message.includes(options.userStatus));
        return true;
      });
    } finally {
      await h.close();
    }
  }
});

test("live_doctor_warns_when_default_cwd_or_allowed_root_is_denied", async () => {
  const h = await setup();
  try {
    h.config.codex.default_cwd = h.config.state.dir;
    h.config.files.allowed_roots = [h.config.codex.home];
    const messages = await doctor(h.config, h.client, h.api);
    assert.ok(
      messages.some(
        (line) =>
          line.includes(h.config.state.dir) && line.includes("denied root"),
      ),
    );
    assert.ok(
      messages.some(
        (line) =>
          line.includes(h.config.codex.home) && line.includes("denied root"),
      ),
    );
  } finally {
    await h.close();
  }
});
