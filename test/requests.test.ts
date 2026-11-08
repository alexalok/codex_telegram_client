import assert from "node:assert/strict";
import test from "node:test";
import type { ServerRequest } from "../src/codex/generated/ServerRequest.js";
import { Requests } from "../src/requests/index.js";
import { Sync } from "../src/sync/index.js";
import { Poller } from "../src/telegram/poller.js";
import { harness } from "./helpers/harness.js";

test("S15_approval_once_questions_aggregate_and_secret_never_persists", async () => {
  const h = await harness();
  try {
    h.addThread("a");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const requests = new Requests(h.store, h.client, h.sender, sync, h.config);
    const replies: unknown[] = [];
    h.client.respond = (_id, result) => {
      replies.push(result);
    };
    await requests.handle({
      id: 5,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "a", turnId: "t", command: "echo ok" },
    } as ServerRequest);
    const row = h.store.get<{ local_id: number; message_ids: string }>(
      "SELECT * FROM server_requests",
    );
    assert.ok(row);
    const topic = sync.byThread("a");
    assert.ok(topic);
    const message = {
      message_id: JSON.parse(row.message_ids)[0],
      message_thread_id: topic.message_thread_id ?? 0,
      date: 1,
      chat: { id: -100 },
    };
    await requests.callback({
      id: "cb",
      from: { id: 7 },
      message,
      data: `a:${row.local_id}:0`,
    });
    await requests.callback({
      id: "cb2",
      from: { id: 7 },
      message,
      data: `a:${row.local_id}:0`,
    });
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0], { decision: "accept" });
    await requests.handle({
      id: 6,
      method: "item/tool/requestUserInput",
      params: {
        threadId: "a",
        turnId: "t",
        itemId: "i",
        questions: [
          {
            id: "one",
            question: "First",
            header: "First",
            isOther: true,
            isSecret: false,
            options: null,
          },
          {
            id: "secret",
            question: "Password",
            header: "Secret",
            isOther: false,
            isSecret: true,
            options: null,
          },
        ],
      },
    } as ServerRequest);
    const q = h.store.get<{ local_id: number; message_ids: string }>(
      "SELECT * FROM server_requests WHERE rpc_id='6'",
    );
    assert.ok(q);
    const ids = JSON.parse(q.message_ids) as number[];
    await requests.reply({
      ...message,
      from: { id: 7 },
      text: "answer",
      reply_to_message: { message_id: ids[0] },
    });
    assert.equal(replies.length, 1);
    await requests.secret(
      {
        update_id: 90,
        message: {
          ...message,
          from: { id: 7 },
          text: "SECRET_BYTES",
          reply_to_message: { message_id: ids[1] },
        },
      },
      q.local_id,
    );
    assert.equal(replies.length, 2);
    assert.ok(
      !JSON.stringify(
        h.store.all("SELECT * FROM server_request_answers"),
      ).includes("SECRET_BYTES"),
    );
    assert.ok(h.botCalls.some((c) => c.method === "deleteMessage"));
  } finally {
    await h.close();
  }
});
test("S24_stale_and_pruned_secret_replies_redact_before_disk_including_send_result_window", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const requests = new Requests(h.store, h.client, h.sender, sync, h.config);
    const poller = new Poller(h.store, h.api, [7], 42);
    poller.onSecret = (u, id) => requests.secret(u, id);
    h.store.run("INSERT INTO secret_prompts VALUES(1,999,0)");
    for (const [updateId, replyId, text, from] of [
      [1, 1, "SECRET_A", 42],
      [2, 2, "SECRET_B", 42],
      [3, 3, "ordinary", 88],
    ] as const) {
      await poller.ingest(
        [
          {
            update_id: updateId,
            message: {
              message_id: 100 + updateId,
              date: 1,
              chat: { id: -100 },
              from: { id: 7 },
              text,
              reply_to_message: {
                message_id: replyId,
                from: { id: from },
                text: "🔒 Secret question — reply to this message to answer",
              },
            },
          },
        ],
        false,
      );
    }
    const rows = h.store.all<{ json: string; state: string }>(
      "SELECT * FROM updates ORDER BY update_id",
    );
    assert.ok(!rows[0]?.json.includes("SECRET_A"));
    assert.ok(!rows[1]?.json.includes("SECRET_B"));
    assert.equal(rows[2]?.state, "new");
    assert.ok(rows[2]?.json.includes("ordinary"));
    assert.equal(
      h.botCalls.filter((c) => c.method === "deleteMessage").length,
      2,
    );
  } finally {
    await h.close();
  }
});
