import assert from "node:assert/strict";
import test from "node:test";
import type { ServerNotification } from "../src/codex/generated/ServerNotification.js";
import type { Thread } from "../src/codex/generated/v2/Thread.js";
import type { ThreadItem } from "../src/codex/generated/v2/ThreadItem.js";
import type { Turn } from "../src/codex/generated/v2/Turn.js";
import { Files } from "../src/files/index.js";
import { renderMarkdown, stripHtml } from "../src/render/index.js";
import { Sync } from "../src/sync/index.js";
import { Outputs } from "../src/turns/output.js";
import { harness } from "./helpers/harness.js";

const agent = (
  id: string,
  text: string,
  phase:
    | "commentary"
    | "final_answer"
    | "partial_answer"
    | null = "final_answer",
): ThreadItem => ({
  type: "agentMessage",
  id,
  text,
  phase,
  memoryCitation: null,
  delivery: null,
  questions: null,
});
const user = (
  id: string,
  text: string,
  clientId: string | null = null,
): ThreadItem => ({
  type: "userMessage",
  id,
  clientId,
  content: [{ type: "text", text, text_elements: [] }],
});
const turn = (
  id: string,
  items: ThreadItem[],
  completed = true,
  at = 100,
): Turn => ({
  id,
  items,
  rootTurnId: null,
  itemsView: "full",
  status: completed ? "completed" : "inProgress",
  error: null,
  startedAt: at - 1,
  completedAt: completed ? at : null,
  durationMs: completed ? 1000 : null,
});
function validHtml(html: string): void {
  const stack: string[] = [];
  for (const token of html.matchAll(/<\/?([a-z]+)[^>]*>/g)) {
    if (token[0].startsWith("</")) assert.equal(stack.pop(), token[1]);
    else stack.push(token[1] ?? "");
  }
  assert.deepEqual(stack, []);
  assert.ok(stripHtml(html).length <= 4096);
}
async function setup(progress: "compact" | "off" = "off") {
  const h = await harness();
  h.config.telegram.progress = progress;
  const sync = new Sync(h.store, h.client, h.sender, h.config);
  let output = new Outputs(h.store, h.client, h.sender, sync, h.config);
  const histories = new Map<string, Turn[]>();
  h.setHandler((method, params) => {
    const turns = histories.get(String(params.threadId));
    if (!turns) return;
    const offset = Number(params.cursor ?? 0);
    if (method === "thread/turns/list")
      return {
        data: turns.slice(offset, offset + 2),
        nextCursor: offset + 2 < turns.length ? String(offset + 2) : null,
      };
    if (method === "thread/items/list") {
      const items = turns.find((x) => x.id === params.turnId)?.items ?? [];
      return {
        data: items.slice(offset, offset + 2).map((item) => ({
          turnId: params.turnId,
          item,
          startedAtMs: null,
          completedAtMs: null,
        })),
        nextCursor: offset + 2 < items.length ? String(offset + 2) : null,
      };
    }
  });
  const waiting: { resolve: () => void; reject: (error: unknown) => void }[] =
    [];
  h.client.on("notification", (notification) => {
    const waiter = waiting.shift();
    void (async () => {
      if (notification.method.startsWith("thread/"))
        await sync.daemon(
          notification.method,
          notification.params as Record<string, unknown>,
        );
      await output.daemon(notification);
    })().then(waiter?.resolve, waiter?.reject);
  });
  sync.onResume = (topic) => output.resume(topic);
  return {
    ...h,
    sync,
    get output() {
      return output;
    },
    history(id: string, turns: Turn[]) {
      histories.set(id, turns);
      const thread = h.threads.get(id);
      if (thread) thread.turns = turns;
    },
    topic(id = "thread", telegramId = 40) {
      h.addThread(id, { preview: "" });
      const row = sync.insertTelegram(telegramId, id);
      h.store.run(
        "UPDATE topics SET thread_id=?,create_state='ready',last_activity_at=0 WHERE id=?",
        id,
        row.id,
      );
      return sync.topic(row.id);
    },
    emit(method: ServerNotification["method"], params: unknown): Promise<void> {
      return new Promise((resolve, reject) => {
        waiting.push({ resolve, reject });
        h.notify(method, params);
      });
    },
    restart() {
      output.close();
      output = new Outputs(h.store, h.client, h.sender, sync, h.config);
      return output;
    },
    close: async () => {
      output.close();
      await h.close();
    },
  };
}

test("Markdown closes streaming constructs, escapes HTML, and chunks valid codepoint-safe HTML", () => {
  const chunks = renderMarkdown(
    "## Hello\n\n**bold** and *italic* with `a < b`\n> quoted\n\n```ts\n" +
      "🐈<&".repeat(1800),
  );
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    validHtml(chunk.html);
    assert.equal(stripHtml(chunk.html), chunk.text);
    assert.ok(!chunk.text.includes("\uFFFD"));
  }
  assert.match(chunks[0]?.html ?? "", /<b>Hello<\/b>/);
  assert.match(chunks[0]?.html ?? "", /<code>a &lt; b<\/code>/);
  assert.match(
    renderMarkdown("**unfinished")[0]?.html ?? "",
    /^<b>unfinished<\/b>$/,
  );
  assert.equal(
    renderMarkdown("[safe](https://example.com?a=1&b=2) <script>x</script>")[0]
      ?.html,
    '<a href="https://example.com?a=1&amp;b=2">safe</a> &lt;script&gt;x&lt;/script&gt;',
  );
  assert.ok(
    !renderMarkdown("[x](javascript:alert(1))")[0]?.html.includes("href="),
  );
});

test("HTML chunking preserves visible text and prefers paragraph boundaries", () => {
  const text = `${"a".repeat(3000)}\n\n${"b".repeat(2500)}`;
  const chunks = renderMarkdown(text);
  assert.equal(chunks.length, 2);
  assert.equal(chunks.map((x) => x.text).join(""), text);
  assert.equal(chunks[0]?.text, `${"a".repeat(3000)}\n\n`);
  chunks.forEach((chunk) => validHtml(chunk.html));
});

test("S17_stream_placeholder_is_reused_after_restart_and_completion_is_idempotent", async () => {
  const h = await setup();
  try {
    const topic = h.topic();
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("t", [], false),
    });
    await h.emit("item/started", {
      threadId: "thread",
      turnId: "t",
      item: agent("a", ""),
    });
    const before = h.store.get<{ message_ids: string; send_ids: string }>(
      "SELECT * FROM rendered_items WHERE item_id='a'",
    );
    assert.ok(before);
    assert.equal(JSON.parse(before.send_ids).length, 1);
    assert.equal(
      h.botCalls.filter((x) => x.method === "sendMessage").length,
      1,
    );
    await h.emit("item/agentMessage/delta", {
      threadId: "thread",
      turnId: "t",
      itemId: "a",
      delta: "partial",
    });
    h.history("thread", [turn("t", [agent("a", "**Final answer**")])]);
    await h.restart().recover();
    const row = h.store.get<{ finalized_at: number; message_ids: string }>(
      "SELECT * FROM rendered_items WHERE item_id='a'",
    );
    assert.ok(row?.finalized_at);
    assert.equal(row.message_ids, before.message_ids);
    assert.equal(
      h.botCalls.filter((x) => x.method === "sendMessage").length,
      1,
    );
    assert.equal(
      h.botCalls.filter((x) => x.method === "editMessageText").at(-1)?.params
        .text,
      "<b>Final answer</b>",
    );
    await h.output.recover();
    assert.equal(
      h.store.get("SELECT finalize_pending FROM turns WHERE turn_id='t'")
        ?.finalize_pending,
      0,
    );
    assert.equal(h.sync.topic(topic.id).last_activity_at, 100000);
  } finally {
    await h.close();
  }
});

test("S17_completion_without_output_rows_and_pending_send_recover_from_paginated_history", async () => {
  const h = await setup();
  try {
    const topic = h.topic();
    const items = [
      user("u", "question"),
      agent("c", "working", null),
      agent("a", "answer from last item", null),
    ];
    h.history("thread", [
      turn("old1", [], true, 1),
      turn("old2", [], true, 2),
      turn("t", items),
    ]);
    h.store.run(
      "INSERT INTO turns(turn_id,thread_id,started_by,mode,started_at,completed_at,status,finalize_pending) VALUES ('t','thread','telegram','fallback',0,100000,'completed',1)",
    );
    await h.output.recover();
    assert.ok(
      h.botCalls.some(
        (x) =>
          x.method === "sendMessage" &&
          x.params.text === "answer from last item",
      ),
    );
    assert.ok(
      h.calls.some(
        (x) => x.method === "thread/turns/list" && x.params.cursor === "2",
      ),
    );
    assert.ok(
      h.calls.some(
        (x) => x.method === "thread/items/list" && x.params.cursor === "2",
      ),
    );
    h.history("thread", [
      turn("pending", [agent("pending-item", "pending send")], true, 101),
    ]);
    h.store.run(
      "INSERT INTO turns(turn_id,thread_id,started_by,mode,started_at,completed_at,status,finalize_pending) VALUES ('pending','thread','telegram','phase',0,101000,'completed',1)",
    );
    h.store.run(
      "INSERT INTO rendered_items(item_id,thread_id,turn_id) VALUES ('pending-item','thread','pending')",
    );
    const send = h.store.sendIntent("final_item", "pending-item", 0, topic.id);
    h.store.run(
      "UPDATE rendered_items SET send_ids=? WHERE item_id='pending-item'",
      JSON.stringify([send.id]),
    );
    await h.restart().recover();
    assert.equal(
      h.store.get("SELECT state FROM sends WHERE id=?", send.id)?.state,
      "done",
    );
    assert.equal(
      h.botCalls.filter(
        (x) => x.method === "sendMessage" && x.params.text === "pending send",
      ).length,
      1,
    );
  } finally {
    await h.close();
  }
});

test("S17_lost_send_result_retries_once_and_second_crash_remains_durably_failed", async () => {
  const h = await setup();
  try {
    const topic = h.topic();
    h.history("thread", [turn("t", [agent("a", "recover me")])]);
    h.store.run(
      "INSERT INTO turns(turn_id,thread_id,started_by,started_at,completed_at,status,finalize_pending) VALUES ('t','thread','telegram',0,100000,'completed',1)",
    );
    h.store.run(
      "INSERT INTO rendered_items(item_id,thread_id,turn_id) VALUES ('a','thread','t')",
    );
    const send = h.store.sendIntent("final_item", "a", 0, topic.id);
    h.store.run(
      "UPDATE rendered_items SET send_ids=? WHERE item_id='a'",
      JSON.stringify([send.id]),
    );
    h.store.beginSend(send.id);
    await h.api.call("sendMessage", {
      message_thread_id: 40,
      text: "recover me",
    });
    await h.restart().recover();
    assert.equal(
      h.botCalls.filter(
        (x) => x.method === "sendMessage" && x.params.text === "recover me",
      ).length,
      2,
    );
    assert.equal(
      h.store.get("SELECT attempts FROM sends WHERE id=?", send.id)?.attempts,
      2,
    );
    // Reconstruct the second send/commit crash window: both remote sends happened,
    // neither result is usable. A third transmission must never occur.
    h.store.run(
      "UPDATE sends SET state='in_flight',result=NULL WHERE id=?",
      send.id,
    );
    h.store.run(
      "UPDATE rendered_items SET finalized_at=NULL,message_ids='[]' WHERE item_id='a'",
    );
    h.store.run("UPDATE turns SET finalize_pending=1 WHERE turn_id='t'");
    await h.restart().recover();
    assert.equal(
      h.botCalls.filter(
        (x) => x.method === "sendMessage" && x.params.text === "recover me",
      ).length,
      2,
    );
    assert.equal(
      h.store.get("SELECT state FROM sends WHERE id=?", send.id)?.state,
      "failed",
    );
    assert.equal(
      h.store.get("SELECT finalize_pending FROM turns WHERE turn_id='t'")
        ?.finalize_pending,
      1,
    );
  } finally {
    await h.close();
  }
});

test("S17_running_recovery_reattaches_without_finalizing_and_final_edit_waits_for_application", async () => {
  const h = await setup();
  try {
    h.topic();
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("t", [], false),
    });
    await h.emit("item/started", {
      threadId: "thread",
      turnId: "t",
      item: agent("a", ""),
    });
    h.history("thread", [turn("t", [agent("a", "still running")], false)]);
    await h.restart().recover();
    assert.equal(
      h.store.get("SELECT finalized_at FROM rendered_items WHERE item_id='a'")
        ?.finalized_at,
      null,
    );
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    h.setBotHandler(async (method) => {
      if (method === "editMessageText") {
        entered = true;
        await gate;
      }
    });
    const completing = h.emit("turn/completed", {
      threadId: "thread",
      turn: turn("t", [agent("a", "done")]),
    });
    while (!entered)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      h.store.get("SELECT finalize_pending FROM turns WHERE turn_id='t'")
        ?.finalize_pending,
      1,
    );
    assert.equal(
      h.store.get("SELECT finalized_at FROM rendered_items WHERE item_id='a'")
        ?.finalized_at,
      null,
    );
    release?.();
    await completing;
    assert.ok(
      h.store.get("SELECT finalized_at FROM rendered_items WHERE item_id='a'")
        ?.finalized_at,
    );
  } finally {
    await h.close();
  }
});

test("S19_fallback_mixed_phase_and_interrupted_turns_promote_only_allowed_final_items", async () => {
  const h = await setup();
  try {
    h.topic();
    let transformed = 0;
    h.output.transformFinal = async (_topic, _item, text) => {
      transformed++;
      return text;
    };
    for (const [id, phase, status] of [
      ["fallback", null, "completed"],
      ["mixed", "commentary", "completed"],
      ["interrupted", null, "interrupted"],
    ] as const) {
      await h.emit("turn/started", {
        threadId: "thread",
        turn: turn(id, [], false),
      });
      await h.emit("item/started", {
        threadId: "thread",
        turnId: id,
        item: agent(`${id}-first`, "working /secret/path", phase),
      });
      await h.emit("item/completed", {
        threadId: "thread",
        turnId: id,
        item: agent(`${id}-last`, `${id} answer`, null),
      });
      assert.equal(
        h.botCalls.filter(
          (x) => x.method === "sendMessage" && x.params.text === `${id} answer`,
        ).length,
        0,
      );
      await h.emit("turn/completed", {
        threadId: "thread",
        turn: {
          ...turn(id, [
            agent(`${id}-first`, "working", phase),
            agent(`${id}-last`, `${id} answer`, null),
          ]),
          status,
        },
      });
    }
    assert.equal(transformed, 2);
    assert.equal(
      h.botCalls.filter(
        (x) =>
          x.method === "sendMessage" && x.params.text === "interrupted answer",
      ).length,
      0,
    );
    assert.ok(
      h.botCalls.some((x) => String(x.params.text).includes("interrupted")),
    );
  } finally {
    await h.close();
  }
});

test("S19_five_topics_thirty_commentaries_keep_progress_compact_and_finish_without_429", async () => {
  const h = await setup("compact");
  try {
    await Promise.all(
      Array.from({ length: 5 }, async (_, n) => {
        const id = `thread${n}`;
        h.topic(id, 40 + n);
        await h.emit("turn/started", {
          threadId: id,
          turn: turn(`t${n}`, [], false),
        });
        for (let i = 0; i < 30; i++)
          await h.emit("item/completed", {
            threadId: id,
            turnId: `t${n}`,
            item: agent(`c${n}-${i}`, `commentary ${i}`, "commentary"),
          });
        await h.emit("item/started", {
          threadId: id,
          turnId: `t${n}`,
          item: agent(`a${n}`, ""),
        });
        await h.emit("item/completed", {
          threadId: id,
          turnId: `t${n}`,
          item: agent(`a${n}`, `answer ${n}`),
        });
        await h.emit("turn/completed", {
          threadId: id,
          turn: turn(`t${n}`, [agent(`a${n}`, `answer ${n}`)]),
        });
      }),
    );
    assert.equal(
      h.store.get(
        "SELECT COUNT(*) AS n FROM rendered_items WHERE finalized_at IS NOT NULL",
      )?.n,
      5,
    );
    assert.equal(
      h.botCalls.filter((x) => x.method === "sendMessage").length,
      10,
    );
    assert.equal(
      h.store.get("SELECT COUNT(*) AS n FROM sends WHERE attempts>1")?.n,
      0,
    );
    for (let n = 0; n < 5; n++)
      assert.ok(
        h.botCalls.some(
          (x) =>
            x.method === "editMessageText" && x.params.text === `answer ${n}`,
        ),
      );
  } finally {
    await h.close();
  }
});

test("S3_resume_catches_latest_external_turn_only_and_backfill_posts_no_historical_answers", async () => {
  const h = await setup();
  try {
    const topic = h.topic();
    h.history("thread", [
      turn(
        "t3",
        [user("u3", "latest prompt"), agent("a3", "latest answer")],
        true,
        103,
      ),
      turn("t2", [agent("a2", "old answer2")], true, 102),
      turn("t1", [agent("a1", "old answer1")], true, 101),
    ]);
    await h.output.resume(topic);
    assert.ok(h.botCalls.some((x) => x.params.text === "latest answer"));
    assert.ok(
      h.botCalls.some((x) =>
        String(x.params.text).includes(
          "2 earlier turns ran elsewhere and are not shown",
        ),
      ),
    );
    assert.ok(
      h.botCalls.some(
        (x) =>
          String(x.params.text).includes("<b>app</b>") &&
          String(x.params.text).includes("latest prompt"),
      ),
    );
    assert.ok(
      !h.botCalls.some((x) => /old answer[12]/.test(String(x.params.text))),
    );
    const count = h.botCalls.length;
    await h.output.resume(h.sync.topic(topic.id));
    assert.equal(h.botCalls.length, count);
    const historical = h.addThread("history", {
      preview: "",
      turns: [turn("historical", [agent("old", "must not replay")], true, 50)],
    });
    h.history("history", historical.turns as Turn[]);
    await h.sync.mapThread(historical as unknown as Thread);
    assert.ok(
      !h.botCalls.some((x) =>
        String(x.params.text).includes("must not replay"),
      ),
    );
  } finally {
    await h.close();
  }
});

test("HTML rejection falls back to visible plaintext on the same send intent and edit revision", async () => {
  const h = await setup();
  try {
    h.topic();
    h.setBotHandler((_method, params) => {
      if (params.parse_mode === "HTML") throw Error("can't parse entities");
    });
    await h.sender.send("notice", "html", 0, 1, {
      method: "sendMessage",
      params: {
        message_thread_id: 40,
        text: "<b>A &amp; B</b>",
        parse_mode: "HTML",
      },
    });
    assert.ok(
      h.botCalls.some(
        (x) =>
          x.method === "sendMessage" &&
          x.params.text === "A & B" &&
          !x.params.parse_mode,
      ),
    );
    assert.equal(
      h.store.get("SELECT attempts FROM sends WHERE owner_id='html'")?.attempts,
      1,
    );
    await h.sender.edit(1, 999, 7, {
      text: "<code>x &lt; y</code>",
      parse_mode: "HTML",
    });
    assert.equal(h.botCalls.at(-1)?.params.text, "x < y");
  } finally {
    await h.close();
  }
});

test("Sender fails definite 4xx once and records missing-topic failure before orphan callback", async () => {
  const h = await setup();
  try {
    h.topic();
    h.setBotHandler(() => {
      throw Error("Bad Request: forbidden action");
    });
    await assert.rejects(
      h.sender.send("notice", "definite", 0, 1, {
        method: "sendMessage",
        params: { text: "x" },
      }),
    );
    assert.equal(
      h.store.get("SELECT attempts FROM sends WHERE owner_id='definite'")
        ?.attempts,
      1,
    );
    h.setBotHandler(() => {
      throw Error("message thread not found");
    });
    h.sender.onTopicMissing = async () => {
      assert.equal(
        h.store.get("SELECT state FROM sends WHERE owner_id='missing'")?.state,
        "failed",
      );
      throw Error("daemon unavailable during orphan archive");
    };
    await assert.rejects(
      h.sender.send("notice", "missing", 0, 1, {
        method: "sendMessage",
        params: { text: "x" },
      }),
      /message thread not found/,
    );
    assert.equal(
      h.store.get("SELECT state FROM sends WHERE owner_id='missing'")?.state,
      "failed",
    );
  } finally {
    await h.close();
  }
});

test("S17_recovery_buffers_live_notifications_and_reattaches_pending_media", async () => {
  const h = await setup();
  try {
    h.topic();
    h.store.run(
      "INSERT INTO turns(turn_id,thread_id,started_by,started_at) VALUES ('t','thread','telegram',0)",
    );
    let release: (() => void) | undefined;
    let reached = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.setHandler(async (method) => {
      if (method === "thread/turns/list") {
        reached = true;
        await gate;
        return { data: [turn("t", [], false)], nextCursor: null };
      }
      if (method === "thread/items/list") return { data: [], nextCursor: null };
    });
    const recovery = h.output.recover();
    while (!reached)
      await new Promise<void>((resolve) => setImmediate(resolve));
    let delivered = false;
    const notification = h
      .emit("item/started", {
        threadId: "thread",
        turnId: "t",
        item: agent("a", ""),
      })
      .then(() => {
        delivered = true;
      });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(delivered, false);
    assert.equal(h.botCalls.length, 0);
    release?.();
    await recovery;
    await notification;
    h.store.run(
      "INSERT INTO output_media(item_id,path,kind,state) VALUES ('a','/image.png','photo','pending')",
    );
    let media = 0;
    h.output.deliverMedia = async (_topic, itemId) => {
      media++;
      h.store.run(
        "UPDATE output_media SET state='done' WHERE item_id=?",
        itemId,
      );
    };
    await h.emit("turn/completed", {
      threadId: "thread",
      turn: turn("t", [agent("a", "complete")]),
    });
    assert.equal(media, 1);
    assert.equal(
      h.store.get("SELECT state FROM output_media WHERE item_id='a'")?.state,
      "done",
    );
  } finally {
    await h.close();
  }
});

test("Telegram clientId arriving before the start RPC response corrects ownership and avoids an app quote", async () => {
  const h = await setup();
  try {
    const topic = h.topic();
    h.store.run(
      "INSERT INTO inputs(topic_id,user_id,client_user_message_id,state,created_at) VALUES (?,7,'client-id','in_flight',0)",
      topic.id,
    );
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("t", [], false),
    });
    await h.emit("item/completed", {
      threadId: "thread",
      turnId: "t",
      item: user("u", "local prompt", "client-id"),
    });
    assert.equal(
      h.store.get("SELECT started_by FROM turns WHERE turn_id='t'")?.started_by,
      "telegram",
    );
    assert.equal(
      h.botCalls.filter((call) => call.method === "sendMessage").length,
      0,
    );
  } finally {
    await h.close();
  }
});

test("Progress keeps only eight actions, throttles streaming, and collapses after completion", async () => {
  const h = await setup("compact");
  h.config.telegram.progress_keep = "collapse";
  try {
    h.config.telegram.stream_edit_interval_ms = 1;
    h.config.telegram.edits_per_minute = 60000;
    h.topic();
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("t", [], false),
    });
    await h.emit("item/completed", {
      threadId: "thread",
      turnId: "t",
      item: agent("c", "Working", "commentary"),
    });
    const plan = Array.from({ length: 12 }, (_, i) => ({
      step: `step-${i}`,
      status: "pending",
    }));
    await h.emit("turn/plan/updated", {
      threadId: "thread",
      turnId: "t",
      explanation: "Plan",
      plan,
    });
    for (
      let i = 0;
      i < 100 &&
      !h.botCalls.some((x) => String(x.params.text).includes("step-11"));
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 2));
    const progress = h.botCalls.findLast((x) =>
      String(x.params.text).includes("step-11"),
    );
    assert.ok(progress);
    assert.ok(String(progress.params.text).includes("<blockquote expandable>"));
    assert.ok(!String(progress.params.text).includes("step-3\n"));
    assert.equal(
      (String(progress.params.text).match(/step-/g) ?? []).length,
      8,
    );
    await h.emit("item/started", {
      threadId: "thread",
      turnId: "t",
      item: agent("a", ""),
    });
    await h.emit("item/agentMessage/delta", {
      threadId: "thread",
      turnId: "t",
      itemId: "a",
      delta: "**streaming",
    });
    for (
      let i = 0;
      i < 100 && !h.botCalls.some((x) => x.params.text === "<b>streaming</b>");
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 2));
    assert.ok(h.botCalls.some((x) => x.params.text === "<b>streaming</b>"));
    await h.emit("turn/completed", {
      threadId: "thread",
      turn: turn("t", [agent("a", "Final")]),
    });
    assert.equal(h.botCalls.at(-1)?.params.text, "Plan");
  } finally {
    await h.close();
  }
});

test("S3_backfill_200_threads_creates_topics_without_replaying_historical_turns", async () => {
  const h = await setup();
  try {
    for (let i = 0; i < 200; i++) {
      const id = `historic${i}`;
      const turns = [
        turn(
          `old${i}`,
          [agent(`old-item${i}`, "historical answer must not appear")],
          true,
          50,
        ),
      ];
      const thread = h.addThread(id, { preview: "", turns });
      h.history(id, turns);
      await h.sync.mapThread(thread as unknown as Thread);
    }
    assert.equal(
      h.botCalls.filter((x) => x.method === "createForumTopic").length,
      200,
    );
    assert.equal(
      h.botCalls.filter((x) => x.method === "sendMessage").length,
      0,
    );
  } finally {
    await h.close();
  }
});

test("S17_pending_media_recovers_even_when_text_already_finalized", async () => {
  const h = await setup();
  try {
    h.topic();
    h.history("thread", [turn("t", [agent("a", "done")])]);
    await h.emit("turn/completed", {
      threadId: "thread",
      turn: turn("t", [agent("a", "done")]),
    });
    h.store.run(
      "INSERT INTO output_media(item_id,path,kind,state) VALUES ('a','/image.png','photo','pending')",
    );
    let delivered = 0;
    h.restart().deliverMedia = async (_topic, id) => {
      delivered++;
      h.store.run("UPDATE output_media SET state='done' WHERE item_id=?", id);
    };
    await h.output.recover();
    assert.equal(delivered, 1);
  } finally {
    await h.close();
  }
});

test("S3_restart_skips_tracked_older_external_placeholder_when_newer_app_turns_finished", async () => {
  const h = await setup();
  try {
    h.topic();
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("first", [], false, 101),
    });
    await h.emit("item/started", {
      threadId: "thread",
      turnId: "first",
      item: agent("a1", ""),
    });
    h.history("thread", [
      turn("latest", [agent("a3", "latest answer")], true, 103),
      turn("middle", [agent("a2", "middle answer")], true, 102),
      turn("first", [agent("a1", "older answer")], true, 101),
    ]);
    await h.restart().recover();
    assert.ok(
      !h.botCalls.some(
        (x) =>
          x.params.text === "older answer" || x.params.text === "middle answer",
      ),
    );
    assert.ok(h.botCalls.some((x) => x.params.text === "latest answer"));
    assert.ok(
      h.botCalls.some((x) =>
        String(x.params.text).includes("2 earlier turns ran elsewhere"),
      ),
    );
    const before = h.botCalls.length;
    await h.output.recover();
    assert.equal(h.botCalls.length, before);
  } finally {
    await h.close();
  }
});

test("review3_final_chunks_do_not_consume_edit_budget_and_retry_errors_are_quiet", async () => {
  const h = await setup();
  try {
    h.addThread("r3");
    await h.sync.reconcile(true);
    await h.output.daemon({
      method: "error",
      params: {
        threadId: "r3",
        turnId: "t",
        willRetry: true,
        error: {
          message: "retry me",
          codexErrorInfo: null,
          additionalDetails: null,
        },
      },
    });
    assert.ok(
      !h.botCalls.some((c) => String(c.params.text).includes("retry me")),
    );
    const t = turn("t", [agent("a", "finished", null)]);
    await h.output.daemon({
      method: "turn/completed",
      params: { threadId: "r3", turn: t },
    });
    assert.equal(
      h.botCalls.filter((c) => c.method === "editMessageText").length,
      0,
    );
  } finally {
    await h.close();
  }
});

test("review3_deleted_final_is_terminal_and_final_edits_use_lane_one", async () => {
  const h = await setup();
  try {
    h.topic();
    await h.emit("item/started", {
      threadId: "thread",
      turnId: "t",
      item: agent("a", ""),
    });
    const lanes: number[] = [];
    const add = h.queue.add.bind(h.queue);
    h.queue.add = (job) => {
      if (job.bucket === "edits") lanes.push(job.lane);
      return add(job);
    };
    h.setBotHandler((method) => {
      if (method === "editMessageText")
        throw Error("Bad Request: message to edit not found");
    });
    await h.emit("turn/completed", {
      threadId: "thread",
      turn: turn("t", [agent("a", "Final")]),
    });
    assert.deepEqual(lanes, [1]);
    assert.ok(
      h.store.get("SELECT finalized_at FROM rendered_items WHERE item_id='a'")
        ?.finalized_at,
    );
    assert.equal(
      h.store.get("SELECT finalize_pending FROM turns WHERE turn_id='t'")
        ?.finalize_pending,
      0,
    );
  } finally {
    await h.close();
  }
});

test("review3_failed_progress_is_skipped_and_completion_always_advances_watermark", async () => {
  const h = await setup("compact");
  try {
    h.topic();
    h.setBotHandler((method) => {
      if (method === "sendMessage") throw Error("Bad Request: cannot send");
    });
    for (const id of ["c1", "c2"])
      await h.emit("item/completed", {
        threadId: "thread",
        turnId: "t",
        item: agent(id, "thinking", "commentary"),
      });
    assert.equal(
      h.botCalls.filter((c) => c.method === "sendMessage").length,
      1,
    );
    await assert.rejects(
      h.emit("turn/completed", {
        threadId: "thread",
        turn: turn("t", [agent("a", "answer", null)]),
      }),
    );
    assert.equal(
      h.store.get("SELECT last_activity_at FROM topics")?.last_activity_at,
      100000,
    );
  } finally {
    await h.close();
  }
});

test("review3_terminal_error_is_not_repeated_and_model_reroute_is_visible", async () => {
  const h = await setup();
  try {
    h.topic();
    const error = {
      message: "failed uniquely",
      codexErrorInfo: null,
      additionalDetails: null,
    };
    await h.emit("error", {
      threadId: "thread",
      turnId: "t",
      error,
      willRetry: false,
    });
    await h.emit("model/rerouted", {
      threadId: "thread",
      turnId: "t",
      fromModel: "one",
      toModel: "two",
      reason: "highRiskCyberActivity",
    });
    const failed = { ...turn("t", []), status: "failed", error };
    await h.emit("turn/completed", { threadId: "thread", turn: failed });
    assert.equal(
      h.botCalls.filter((c) =>
        String(c.params.text).includes("failed uniquely"),
      ).length,
      1,
    );
    assert.ok(
      h.botCalls.some(
        (c) => c.params.text === "Model changed from one to two.",
      ),
    );
    assert.ok(h.botCalls.some((c) => c.params.text === "Turn failed."));
  } finally {
    await h.close();
  }
});

test("review3_failed_media_does_not_fail_text_or_prevent_progress_collapse", async () => {
  const h = await setup("compact");
  h.config.telegram.progress_keep = "collapse";
  try {
    const topic = h.topic();
    const files = new Files(h.store, h.sender, h.config);
    h.output.deliverMedia = (topic, item, message) =>
      files.deliverMedia(topic, item, message);
    await h.emit("item/completed", {
      threadId: "thread",
      turnId: "t",
      item: agent("c", "Last headline\nsecond line", "commentary"),
    });
    h.store.run(
      "INSERT INTO output_media(item_id,path,kind,state) VALUES('a',?,'image','pending')",
      `${h.dir}/missing.png`,
    );
    await h.emit("turn/completed", {
      threadId: "thread",
      turn: turn("t", [agent("a", "Answer survived", null)]),
    });
    assert.equal(
      h.store.get("SELECT state FROM output_media WHERE item_id='a'")?.state,
      "failed",
    );
    assert.ok(
      h.store.get("SELECT finalized_at FROM rendered_items WHERE item_id='a'")
        ?.finalized_at,
    );
    assert.equal(h.sync.topic(topic.id).last_activity_at, 100000);
    assert.ok(
      !h.botCalls.some((c) =>
        String(c.params.text).includes("could not be delivered"),
      ),
    );
    assert.equal(h.botCalls.at(-1)?.params.text, "Last headline");
  } finally {
    await h.close();
  }
});

test("live_null_started_waits_for_completed_phase_and_restores_nonanswer_progress", async () => {
  const h = await setup("compact");
  h.config.telegram.progress_keep = "collapse";
  try {
    h.topic();
    h.config.telegram.stream_edit_interval_ms = 1;
    h.config.telegram.edits_per_minute = 60000;
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("live", [], false),
    });
    await h.emit("item/started", {
      threadId: "thread",
      turnId: "live",
      item: agent("comment", "", null),
    });
    assert.equal(
      h.store.get("SELECT mode FROM turns WHERE turn_id='live'")?.mode,
      null,
    );
    await h.emit("item/agentMessage/delta", {
      threadId: "thread",
      turnId: "live",
      itemId: "comment",
      delta: "Checking the workspace",
    });
    await h.emit("item/completed", {
      threadId: "thread",
      turnId: "live",
      item: agent("comment", "Checking the workspace", "commentary"),
    });
    assert.equal(
      h.store.get("SELECT mode FROM turns WHERE turn_id='live'")?.mode,
      "phase",
    );
    await h.emit("item/started", {
      threadId: "thread",
      turnId: "live",
      item: agent("answer", "", null),
    });
    await h.emit("item/agentMessage/delta", {
      threadId: "thread",
      turnId: "live",
      itemId: "answer",
      delta: "The final answer",
    });
    const progressId = h.store.get(
      "SELECT progress_message_id FROM turns WHERE turn_id='live'",
    )?.progress_message_id;
    for (
      let i = 0;
      i < 100 &&
      !h.botCalls.some(
        (c) =>
          c.params.message_id === progressId &&
          c.params.text === "The final answer",
      );
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 2));
    assert.ok(
      h.botCalls.some(
        (c) =>
          c.params.message_id === progressId &&
          c.params.text === "The final answer",
      ),
    );
    await h.emit("item/completed", {
      threadId: "thread",
      turnId: "live",
      item: agent("answer", "The final answer", "final_answer"),
    });
    assert.ok(
      h.store.get(
        "SELECT finalized_at FROM rendered_items WHERE item_id='answer'",
      )?.finalized_at,
    );
    assert.equal(
      h.botCalls.findLast((c) => c.params.message_id === progressId)?.params
        .text,
      "Checking the workspace",
    );
    await h.emit("turn/completed", {
      threadId: "thread",
      turn: turn("live", [
        agent("comment", "Checking the workspace", "commentary"),
        agent("answer", "The final answer", "final_answer"),
      ]),
    });
    assert.equal(
      h.botCalls.findLast((c) => c.params.message_id === progressId)?.params
        .text,
      "Checking the workspace",
    );
    assert.equal(
      h.botCalls.filter(
        (c) =>
          c.method === "sendMessage" && c.params.text === "The final answer",
      ).length,
      1,
    );
  } finally {
    await h.close();
  }
});

test("live_completed_nonnull_promotes_fallback_and_null_answers_never_collapse_into_progress", async () => {
  const h = await setup("compact");
  h.config.telegram.progress_keep = "collapse";
  try {
    h.topic();
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("promote", [], false),
    });
    await h.emit("item/completed", {
      threadId: "thread",
      turnId: "promote",
      item: agent("unknown", "Unclassified text", null),
    });
    assert.equal(
      h.store.get("SELECT mode FROM turns WHERE turn_id='promote'")?.mode,
      "fallback",
    );
    await h.emit("item/started", {
      threadId: "thread",
      turnId: "promote",
      item: agent("final", "", null),
    });
    await h.emit("item/completed", {
      threadId: "thread",
      turnId: "promote",
      item: agent("final", "Classified final", "final_answer"),
    });
    assert.equal(
      h.store.get("SELECT mode FROM turns WHERE turn_id='promote'")?.mode,
      "phase",
    );
    assert.ok(
      h.store.get(
        "SELECT finalized_at FROM rendered_items WHERE item_id='final'",
      )?.finalized_at,
    );
    await h.emit("turn/completed", {
      threadId: "thread",
      turn: turn("promote", [
        agent("unknown", "Unclassified text", null),
        agent("final", "Classified final", "final_answer"),
      ]),
    });
    assert.equal(h.botCalls.at(-1)?.params.text, "Done.");
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("fallback", [], false),
    });
    await h.emit("item/completed", {
      threadId: "thread",
      turnId: "fallback",
      item: agent("null-final", "Fallback answer", null),
    });
    await h.emit("turn/completed", {
      threadId: "thread",
      turn: turn("fallback", [agent("null-final", "Fallback answer", null)]),
    });
    assert.equal(h.botCalls.at(-1)?.params.text, "Done.");
  } finally {
    await h.close();
  }
});

test("live_stalled_turn_has_immediate_working_progress_and_retry_updates_same_message", async () => {
  const h = await setup("compact");
  try {
    h.topic();
    h.config.telegram.stream_edit_interval_ms = 1;
    h.config.telegram.edits_per_minute = 60000;
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("stall", [], false),
    });
    assert.equal(h.botCalls.at(-1)?.params.text, "Working…");
    const before = h.botCalls.filter((c) => c.method === "sendMessage").length;
    await h.emit("error", {
      threadId: "thread",
      turnId: "stall",
      willRetry: true,
      error: {
        message: "Connection interrupted",
        codexErrorInfo: null,
        additionalDetails: null,
      },
    });
    for (
      let i = 0;
      i < 100 &&
      !h.botCalls.some((c) => String(c.params.text).startsWith("Retrying"));
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 2));
    assert.ok(
      h.botCalls.some(
        (c) =>
          c.method === "editMessageText" &&
          String(c.params.text).startsWith("Retrying"),
      ),
    );
    assert.equal(
      h.botCalls.filter((c) => c.method === "sendMessage").length,
      before,
    );
    assert.equal(
      h.store.all("SELECT * FROM sends WHERE owner_kind='notice'").length,
      0,
    );
  } finally {
    await h.close();
  }
});

test("live_pending_archive_and_transient_cooldown_block_output_recovery", async () => {
  const h = await setup("compact");
  try {
    const topic = h.topic();
    h.store.run(
      "INSERT INTO turns(turn_id,thread_id,started_by,started_at) VALUES('archived-turn','thread','telegram',0)",
    );
    h.store.run("UPDATE topics SET desired_archived=1 WHERE id=?", topic.id);
    const before = h.calls.length;
    await h.output.resume(h.sync.topic(topic.id));
    await h.output.recover();
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("other", [], false),
    });
    assert.equal(h.calls.length, before);
    assert.equal(h.botCalls.length, 0);
    assert.equal(
      h.store.get("SELECT * FROM turns WHERE turn_id='other'"),
      undefined,
    );
    h.store.run("UPDATE topics SET desired_archived=NULL WHERE id=?", topic.id);
    h.client.available = () => false;
    await h.output.resume(h.sync.topic(topic.id));
    await h.output.recover();
    assert.equal(h.calls.length, before);
  } finally {
    await h.close();
  }
});

test("live_progress_respects_external_mirroring_and_starts_after_local_client_id", async () => {
  const h = await setup("compact");
  try {
    const topic = h.topic();
    h.config.sync.mirror_external_turns = false;
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("external", [], false),
    });
    assert.equal(h.botCalls.length, 0);
    h.store.run(
      "INSERT INTO inputs(topic_id,user_id,client_user_message_id,state,created_at) VALUES (?,7,'local-id','in_flight',0)",
      topic.id,
    );
    await h.emit("item/started", {
      threadId: "thread",
      turnId: "external",
      item: user("user", "hello", "local-id"),
    });
    assert.equal(h.botCalls.at(-1)?.params.text, "Working…");
    assert.equal(
      h.store.get("SELECT started_by FROM turns WHERE turn_id='external'")
        ?.started_by,
      "telegram",
    );
  } finally {
    await h.close();
  }
});

test("live_reasoning_progress_is_not_prefixed_with_unknown_answer_delta", async () => {
  const h = await setup("compact");
  h.config.telegram.progress_keep = "collapse";
  try {
    h.topic();
    await h.emit("turn/started", {
      threadId: "thread",
      turn: turn("reason", [], false),
    });
    await h.emit("item/started", {
      threadId: "thread",
      turnId: "reason",
      item: agent("answer", "", null),
    });
    await h.emit("item/agentMessage/delta", {
      threadId: "thread",
      turnId: "reason",
      itemId: "answer",
      delta: "Answer text",
    });
    await h.emit("item/reasoning/summaryTextDelta", {
      threadId: "thread",
      turnId: "reason",
      itemId: "reasoning",
      delta: "Checking",
      summaryIndex: 0,
    });
    await h.emit("item/reasoning/summaryTextDelta", {
      threadId: "thread",
      turnId: "reason",
      itemId: "reasoning",
      delta: " details",
      summaryIndex: 0,
    });
    await h.emit("turn/completed", {
      threadId: "thread",
      turn: turn("reason", [agent("answer", "Answer text", null)]),
    });
    assert.equal(h.botCalls.at(-1)?.params.text, "Checking details");
  } finally {
    await h.close();
  }
});

test("live_progress_deletes_by_default_and_delete_failure_does_not_fail_finalization", async () => {
  const h = await setup("compact");
  try {
    assert.equal(h.config.telegram.progress_keep, "delete");
    h.topic();
    for (const [i, failure] of [
      null,
      "Bad Request: message to delete not found",
      "Bad Request: message can't be deleted",
    ].entries()) {
      const id = `delete-${i}`;
      await h.emit("turn/started", {
        threadId: "thread",
        turn: turn(id, [], false),
      });
      const progressId = h.store.get(
        "SELECT progress_message_id FROM turns WHERE turn_id=?",
        id,
      )?.progress_message_id;
      assert.ok(progressId);
      h.setBotHandler((method) => {
        if (method === "deleteMessage" && failure) throw Error(failure);
      });
      await h.emit("turn/completed", {
        threadId: "thread",
        turn: turn(id, [agent(`answer-${i}`, "Final answer")]),
      });
      assert.ok(
        h.botCalls.some(
          (c) =>
            c.method === "deleteMessage" && c.params.message_id === progressId,
        ),
      );
      assert.equal(
        h.store.get("SELECT finalize_pending FROM turns WHERE turn_id=?", id)
          ?.finalize_pending,
        0,
      );
      assert.ok(
        h.store.get(
          "SELECT finalized_at FROM rendered_items WHERE item_id=?",
          `answer-${i}`,
        )?.finalized_at,
      );
      assert.equal(
        h.store.get("SELECT last_activity_at FROM topics")?.last_activity_at,
        100000,
      );
    }
  } finally {
    await h.close();
  }
});
