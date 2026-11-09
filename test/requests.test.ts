import assert from "node:assert/strict";
import test from "node:test";
import type { ServerRequest } from "../src/codex/generated/ServerRequest.js";
import { stripHtml } from "../src/render/index.js";
import { Requests, SECRET_MARKER } from "../src/requests/index.js";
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
      is_topic_message: true,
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

test("review3_request_expiry_is_once_and_reused_rpc_ids_do_not_reuse_other_items", async () => {
  const h = await harness();
  try {
    h.addThread("a");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const requests = new Requests(h.store, h.client, h.sender, sync, h.config);
    const request = {
      id: 15,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "a", turnId: "t", itemId: "first", command: "echo" },
    } as ServerRequest;
    await requests.handle(request);
    await requests.stale();
    const edits = h.botCalls.filter(
      (c) => c.method === "editMessageText",
    ).length;
    await requests.stale();
    assert.equal(
      h.botCalls.filter((c) => c.method === "editMessageText").length,
      edits,
    );
    await requests.handle({
      ...request,
      params: { ...request.params, itemId: "second" },
    } as ServerRequest);
    assert.equal(h.store.all("SELECT * FROM server_requests").length, 2);
  } finally {
    await h.close();
  }
});

test("S15_method_adapters_available_choices_and_stale_reissue_preserve_message_identity", async () => {
  const h = await harness();
  try {
    h.addThread("a");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const requests = new Requests(h.store, h.client, h.sender, sync, h.config);
    const responses: { id: unknown; result: unknown; error: unknown }[] = [];
    h.client.respond = (id, result, error) => {
      responses.push({ id, result, error });
    };
    let rpc = 50;
    for (const [method, extra, index, expected] of [
      [
        "item/commandExecution/requestApproval",
        { availableDecisions: ["cancel", "accept"] },
        0,
        { decision: "cancel" },
      ],
      [
        "item/fileChange/requestApproval",
        {},
        1,
        { decision: "acceptForSession" },
      ],
      [
        "item/permissions/requestApproval",
        { permissions: { network: { enabled: true } } },
        0,
        { permissions: { network: { enabled: true } }, scope: "turn" },
      ],
      ["execCommandApproval", {}, 0, { decision: "approved" }],
      [
        "applyPatchApproval",
        {},
        2,
        { decision: { denied: { rejection: "Declined in Telegram" } } },
      ],
    ] as const) {
      const id = rpc++;
      const req = {
        id,
        method,
        params: {
          threadId: "a",
          conversationId: "a",
          turnId: "t",
          itemId: `i${id}`,
          command: "echo",
          ...extra,
        },
      } as unknown as ServerRequest;
      await requests.handle(req);
      const row = h.store.get<{ local_id: number; message_ids: string }>(
        "SELECT * FROM server_requests WHERE rpc_id=?",
        JSON.stringify(id),
      );
      assert.ok(row);
      if (method === "item/commandExecution/requestApproval") {
        const markup = h.botCalls.at(-1)?.params.reply_markup as {
          inline_keyboard: { text: string }[][];
        };
        assert.deepEqual(
          markup.inline_keyboard.flat().map((b) => b.text),
          ["No, stop turn", "Approve once"],
        );
        const sends = h.botCalls.filter(
          (c) => c.method === "sendMessage",
        ).length;
        await requests.stale();
        await requests.callback({
          id: "stale",
          from: { id: 7 },
          message: {
            message_id: JSON.parse(row.message_ids)[0],
            chat: { id: -100 },
            date: 1,
          },
          data: `a:${row.local_id}:0`,
        });
        assert.equal(h.botCalls.at(-1)?.params.text, "expired");
        await requests.handle(req);
        assert.equal(
          h.botCalls.filter((c) => c.method === "sendMessage").length,
          sends,
        );
        assert.equal(
          h.store.get(
            "SELECT message_ids FROM server_requests WHERE local_id=?",
            row.local_id,
          )?.message_ids,
          row.message_ids,
        );
        assert.equal(
          h.store.get(
            "SELECT state FROM server_requests WHERE local_id=?",
            row.local_id,
          )?.state,
          "open",
        );
      }
      const callback = {
        id: `cb${id}`,
        from: { id: 7 },
        message: {
          message_id: JSON.parse(row.message_ids)[0],
          chat: { id: -100 },
          date: 1,
        },
        data: `a:${row.local_id}:${index}`,
      };
      await requests.callback(callback);
      assert.deepEqual(responses.at(-1)?.result, expected);
      await requests.callback(callback);
      assert.equal(h.botCalls.at(-1)?.params.text, "already answered");
    }
    await requests.handle({
      id: 100,
      method: "mcpServer/elicitation/request",
      params: { threadId: "a" },
    } as ServerRequest);
    assert.deepEqual(responses.at(-1)?.result, {
      action: "decline",
      content: null,
      _meta: null,
    });
    for (const method of [
      "item/tool/call",
      "attestation/generate",
      "account/chatgptAuthTokens/refresh",
    ] as const) {
      await requests.handle({ id: 101, method, params: {} } as ServerRequest);
      assert.equal((responses.at(-1)?.error as { code: number }).code, -32601);
    }
  } finally {
    await h.close();
  }
});

test("review3_prompt_lengths_preserve_secret_marker_and_question_numbering", async () => {
  const h = await harness();
  try {
    h.addThread("a");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const requests = new Requests(h.store, h.client, h.sender, sync, h.config);
    await requests.handle({
      id: 77,
      method: "item/tool/requestUserInput",
      params: {
        threadId: "a",
        turnId: "t",
        itemId: "i",
        questions: [
          {
            id: "q1",
            header: "First",
            question: "Pick",
            isOther: false,
            isSecret: false,
            options: [{ label: "Short", description: "" }],
          },
          {
            id: "q2",
            header: "Second",
            question: "Pick",
            isOther: false,
            isSecret: false,
            options: [
              {
                label: "This option has a label longer than thirty characters",
                description: "",
              },
            ],
          },
          {
            id: "q3",
            header: "Secret",
            question: "🐈".repeat(6000),
            isOther: false,
            isSecret: true,
            options: null,
          },
        ],
      },
    } as ServerRequest);
    const prompts = h.botCalls.filter((c) => c.method === "sendMessage");
    const second = prompts.find((c) =>
      String(c.params.text).startsWith("Second"),
    );
    assert.equal(
      (second?.params.reply_markup as { inline_keyboard: { text: string }[][] })
        .inline_keyboard[0]?.[0]?.text,
      "1",
    );
    const secret = prompts.find((c) =>
      String(c.params.text).startsWith("Secret"),
    );
    assert.ok(String(secret?.params.text).endsWith(SECRET_MARKER));
    assert.ok(String(secret?.params.text).length <= 4096);
    await requests.handle({
      id: 78,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "a",
        turnId: "t",
        itemId: "a",
        command: "c".repeat(6000),
      },
    } as ServerRequest);
    const commandHtml = String(h.botCalls.at(-1)?.params.text);
    assert.ok(stripHtml(commandHtml).length <= 4096);
    assert.ok(commandHtml.endsWith("</code>"));
  } finally {
    await h.close();
  }
});

test("S24_stale_unpruned_secret_reply_is_redacted_deleted_and_expired", async () => {
  const h = await harness();
  try {
    h.addThread("a");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const requests = new Requests(h.store, h.client, h.sender, sync, h.config);
    await requests.handle({
      id: 88,
      method: "item/tool/requestUserInput",
      params: {
        threadId: "a",
        turnId: "t",
        itemId: "i",
        questions: [
          {
            id: "s",
            header: "Secret",
            question: "password?",
            isOther: false,
            isSecret: true,
            options: null,
          },
        ],
      },
    } as ServerRequest);
    const row = h.store.get<{ message_ids: string }>(
      "SELECT * FROM server_requests WHERE rpc_id='88'",
    );
    assert.ok(row);
    await requests.stale();
    const poller = new Poller(h.store, h.api, [7], 42);
    poller.onSecret = (u, id) => requests.secret(u, id);
    await poller.ingest(
      [
        {
          update_id: 10,
          message: {
            message_id: 500,
            chat: { id: -100 },
            date: 1,
            from: { id: 7 },
            text: "stale-secret",
            reply_to_message: { message_id: JSON.parse(row.message_ids)[0] },
          },
        },
      ],
      false,
    );
    assert.ok(
      !h.store
        .get<{ json: string }>("SELECT json FROM updates WHERE update_id=10")
        ?.json.includes("stale-secret"),
    );
    assert.ok(
      h.botCalls.some(
        (c) => c.method === "deleteMessage" && c.params.message_id === 500,
      ),
    );
    assert.equal(h.botCalls.at(-1)?.params.text, "this question has expired");
    assert.equal(h.store.all("SELECT * FROM server_requests").length, 1);
  } finally {
    await h.close();
  }
});

test("S15_command_card_preserves_reason_command_and_proposed_rule_with_clear_decisions", async () => {
  const h = await harness();
  try {
    h.addThread("a");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const requests = new Requests(h.store, h.client, h.sender, sync, h.config);
    const amendment = {
      acceptWithExecpolicyAmendment: {
        execpolicy_amendment: ["curl", "a b", "<host>"],
      },
    };
    await requests.handle({
      id: 90,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "a",
        turnId: "t",
        itemId: "cmd",
        reason: "Fetch <data> & inspect",
        cwd: "/tmp/<work>",
        command: "curl <host> && echo ok",
        proposedExecpolicyAmendment: ["ignored"],
        availableDecisions: ["accept", amendment, "cancel"],
      },
    } as unknown as ServerRequest);
    const card = h.botCalls.findLast((c) => c.method === "sendMessage")?.params;
    assert.ok(card);
    assert.equal(card.parse_mode, "HTML");
    assert.equal(
      card.text,
      "Approval requested\nFetch &lt;data&gt; &amp; inspect\n<code>curl &lt;host&gt; &amp;&amp; echo ok</code>\nCwd: <code>/tmp/&lt;work&gt;</code>\nProposed rule: allow commands starting with <code>curl &quot;a b&quot; &lt;host&gt;</code>",
    );
    const buttons = (
      card.reply_markup as { inline_keyboard: { text: string }[][] }
    ).inline_keyboard.flat();
    assert.deepEqual(
      buttons.map((b) => b.text),
      ["Approve once", "Approve, remember prefix", "No, stop turn"],
    );
    assert.ok(buttons.every((b) => b.text.length <= 30));
    for (const [index, context] of [
      null,
      { host: "<example.org>", protocol: "https" },
    ].entries()) {
      await requests.handle({
        id: 91 + index,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "a",
          turnId: "t",
          itemId: `network-${index}`,
          command: null,
          networkApprovalContext: context,
          proposedExecpolicyAmendment: ["fallback", "two words"],
        },
      } as unknown as ServerRequest);
      const text = String(
        h.botCalls.findLast((c) => c.method === "sendMessage")?.params.text,
      );
      assert.ok(
        text.includes(
          context
            ? "Network host: <code>&lt;example.org&gt;</code>"
            : "Review requested permissions or changes in Codex",
        ),
      );
      assert.ok(text.includes("fallback &quot;two words&quot;"));
    }
  } finally {
    await h.close();
  }
});
