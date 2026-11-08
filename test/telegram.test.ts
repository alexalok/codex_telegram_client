import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store/index.js";
import { BotApi, BotError } from "../src/telegram/api.js";
import { Poller } from "../src/telegram/poller.js";
import { SendQueue } from "../src/telegram/queue.js";

test("S20_update_filter_ignores_unallowed_other_chat_callbacks_and_edits", async () => {
  const store = new Store(":memory:");
  const poller = new Poller(store, new BotApi("secret", -100), [7], 42);
  const allowed = {
    message_id: 1,
    date: 100,
    chat: { id: -100 },
    from: { id: 7 },
    text: "hi",
  };
  assert.equal(poller.allowed({ update_id: 1, message: allowed }), true);
  for (const update of [
    { update_id: 2, message: { ...allowed, from: { id: 8 } } },
    { update_id: 3, message: { ...allowed, chat: { id: -200 } } },
    { update_id: 4, edited_message: allowed },
    {
      update_id: 5,
      callback_query: { id: "a", from: { id: 8 }, message: allowed, data: "x" },
    },
  ])
    assert.equal(poller.allowed(update), false);
  store.close();
});
test("queue coalesces revisions, prioritizes finals, spaces budgets, pauses on 429", async () => {
  let now = 0;
  const seen: string[] = [];
  let rateLimit = true;
  const queue = new SendQueue(
    { sends: 18, edits: 60, presence: 60 },
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
  const stale = queue.add({
    lane: 3,
    bucket: "edits",
    key: "m",
    revision: 1,
    run: async () => {
      seen.push("old");
      return 1;
    },
  });
  const fresh = queue.add({
    lane: 1,
    bucket: "edits",
    key: "m",
    revision: 2,
    run: async () => {
      seen.push("final");
      return 2;
    },
  });
  const limited = queue.add({
    lane: 2,
    bucket: "sends",
    run: async () => {
      if (rateLimit) {
        rateLimit = false;
        throw new BotError(429, "limit", 2);
      }
      seen.push("send");
      return 3;
    },
  });
  await Promise.all([stale, fresh, limited]);
  assert.deepEqual(seen, ["final", "send"]);
  assert.ok(now >= 2000);
  await queue.add({
    lane: 3,
    bucket: "edits",
    key: "m",
    revision: 1,
    run: async () => seen.push("late"),
  });
  assert.ok(!seen.includes("late"));
});
test("secret replies are redacted before journal and offset commit even after request pruning", async () => {
  const store = new Store(":memory:");
  store.run("INSERT INTO secret_prompts VALUES(9,20,0)");
  const poller = new Poller(store, new BotApi("secret", -100), [7], 42);
  await poller.ingest(
    [
      {
        update_id: 1,
        message: {
          message_id: 10,
          date: 100,
          chat: { id: -100 },
          from: { id: 7 },
          text: "NEVER_STORE",
          reply_to_message: { message_id: 9 },
        },
      },
    ],
    false,
  );
  assert.ok(
    !String(store.get("SELECT json FROM updates")?.json).includes(
      "NEVER_STORE",
    ),
  );
  assert.equal(store.get("SELECT state FROM updates")?.state, "processed");
  assert.equal(store.getState("last_update_id"), "1");
  store.close();
});
test("review: 429 retry leaves one durable send attempt", async () => {
  const { harness } = await import("./helpers/harness.js");
  const h = await harness();
  try {
    let calls = 0;
    const original = h.api.call.bind(h.api);
    h.api.call = async (...args: Parameters<typeof original>) => {
      if (calls++ === 0) throw new BotError(429, "rate limited", 1);
      return original(...args);
    };
    await h.sender.send("notice", "rate", 0, null, {
      method: "sendMessage",
      params: { text: "ok" },
    });
    assert.equal(h.store.get("SELECT attempts FROM sends")?.attempts, 1);
  } finally {
    await h.close();
  }
});
