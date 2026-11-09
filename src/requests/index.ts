import type { CodexClient } from "../codex/client.js";
import type { ServerRequest } from "../codex/generated/ServerRequest.js";
import type { CommandExecutionApprovalDecision } from "../codex/generated/v2/CommandExecutionApprovalDecision.js";
import type { CommandExecutionRequestApprovalParams } from "../codex/generated/v2/CommandExecutionRequestApprovalParams.js";
import type { PermissionsRequestApprovalParams } from "../codex/generated/v2/PermissionsRequestApprovalParams.js";
import type { ToolRequestUserInputParams } from "../codex/generated/v2/ToolRequestUserInputParams.js";
import type { Config } from "../config/index.js";
import { escapeHtml, truncateText } from "../render/index.js";
import { KeyedWorkers, type Store } from "../store/index.js";
import type { Sync } from "../sync/index.js";
import type { Sender } from "../telegram/sender.js";
import {
  type Callback,
  type Message,
  topicThreadId,
  type Update,
} from "../telegram/types.js";
export const SECRET_MARKER =
  "🔒 Secret question — reply to this message to answer";
interface RequestRow {
  local_id: number;
  thread_id: string | null;
  turn_id: string | null;
  rpc_id: string;
  method: string;
  params: string;
  message_ids: string;
  state: string;
}
interface Choice {
  label: string;
  response?: unknown;
  question?: string;
  answer?: string;
  number?: number;
}
function commandApprovalHtml(
  p: CommandExecutionRequestApprovalParams & {
    availableDecisions?: CommandExecutionApprovalDecision[];
  },
): string {
  const parts = [{ text: "Approval requested", code: false }];
  if (p.reason) parts.push({ text: `\n${p.reason}`, code: false });
  if (p.command)
    parts.push({ text: "\n", code: false }, { text: p.command, code: true });
  else if (p.networkApprovalContext)
    parts.push(
      { text: "\nNetwork host: ", code: false },
      { text: p.networkApprovalContext.host, code: true },
    );
  else
    parts.push({
      text: "\nReview requested permissions or changes in Codex",
      code: false,
    });
  if (p.cwd)
    parts.push({ text: "\nCwd: ", code: false }, { text: p.cwd, code: true });
  const decision = p.availableDecisions?.find(
    (d) => typeof d === "object" && "acceptWithExecpolicyAmendment" in d,
  );
  const prefix =
    decision &&
    typeof decision === "object" &&
    "acceptWithExecpolicyAmendment" in decision
      ? decision.acceptWithExecpolicyAmendment.execpolicy_amendment
      : p.proposedExecpolicyAmendment;
  if (prefix)
    parts.push(
      { text: "\nProposed rule: allow commands starting with ", code: false },
      {
        text: prefix
          .map((token) => (/\s/.test(token) ? JSON.stringify(token) : token))
          .join(" "),
        code: true,
      },
    );
  let remaining = 4096;
  return parts
    .map(({ text, code }) => {
      const clipped = truncateText(text, remaining);
      remaining -= clipped.length;
      const escaped = escapeHtml(clipped);
      return code && clipped ? `<code>${escaped}</code>` : escaped;
    })
    .join("");
}
export class Requests {
  private secrets = new Map<string, string>();
  private locks = new KeyedWorkers();
  constructor(
    readonly store: Store,
    readonly codex: CodexClient,
    readonly sender: Sender,
    readonly sync: Sync,
    readonly config: Config,
  ) {}
  private choices(row: RequestRow): Choice[] {
    const params = JSON.parse(row.params) as Record<string, unknown>;
    switch (row.method) {
      case "item/commandExecution/requestApproval": {
        const decisions = (params.availableDecisions ?? [
          "accept",
          "acceptForSession",
          "decline",
        ]) as CommandExecutionApprovalDecision[];
        return decisions.map((decision) => ({
          label:
            typeof decision === "string"
              ? ({
                  accept: "Approve once",
                  acceptForSession: "Approve for session",
                  decline: "Decline",
                  cancel: "No, stop turn",
                }[decision] ?? decision)
              : "acceptWithExecpolicyAmendment" in decision
                ? "Approve, remember prefix"
                : "Approve proposed policy",
          response: { decision },
        }));
      }
      case "item/fileChange/requestApproval":
        return [
          { label: "Approve once", response: { decision: "accept" } },
          {
            label: "Approve for session",
            response: { decision: "acceptForSession" },
          },
          { label: "Decline", response: { decision: "decline" } },
        ];
      case "item/permissions/requestApproval": {
        const p = JSON.parse(row.params) as PermissionsRequestApprovalParams;
        const permissions = {
          ...(p.permissions.network ? { network: p.permissions.network } : {}),
          ...(p.permissions.fileSystem
            ? { fileSystem: p.permissions.fileSystem }
            : {}),
        };
        return [
          { label: "Allow for turn", response: { permissions, scope: "turn" } },
          {
            label: "Allow for session",
            response: { permissions, scope: "session" },
          },
          { label: "Decline", response: { permissions: {}, scope: "turn" } },
        ];
      }
      case "execCommandApproval":
      case "applyPatchApproval":
        return [
          { label: "Approve once", response: { decision: "approved" } },
          {
            label: "Approve for session",
            response: { decision: "approved_for_session" },
          },
          {
            label: "Decline",
            response: {
              decision: { denied: { rejection: "Declined in Telegram" } },
            },
          },
        ];
      case "item/tool/requestUserInput":
        return (
          JSON.parse(row.params) as ToolRequestUserInputParams
        ).questions.flatMap((q) =>
          q.isSecret
            ? []
            : (q.options ?? []).map((option, index) => ({
                number: index + 1,
                label: option.label,
                question: q.id,
                answer: option.label,
              })),
        );
      default:
        return [];
    }
  }
  async handle(request: ServerRequest): Promise<void> {
    if (request.method === "mcpServer/elicitation/request") {
      this.codex.respond(request.id, {
        action: "decline",
        content: null,
        _meta: null,
      });
      return;
    }
    if (
      [
        "item/tool/call",
        "attestation/generate",
        "account/chatgptAuthTokens/refresh",
      ].includes(request.method)
    ) {
      this.codex.respond(request.id, undefined, {
        code: -32601,
        message: "Unsupported by Telegram client",
      });
      return;
    }
    const p = request.params as unknown as Record<string, unknown>;
    const threadId = String(p.threadId ?? p.conversationId ?? "");
    const topic = this.sync.byThread(threadId);
    if (!topic || topic.orphaned) return;
    const old = this.store.get<RequestRow>(
      "SELECT * FROM server_requests WHERE rpc_id=? AND thread_id=? AND method=? AND turn_id=? AND json_extract(params, '$.itemId') IS ? ORDER BY local_id DESC LIMIT 1",
      JSON.stringify(request.id),
      threadId,
      request.method,
      String(p.turnId ?? ""),
      typeof p.itemId === "string" ? p.itemId : null,
    );
    let id: number;
    if (old?.state === "stale") {
      id = old.local_id;
      this.store.run(
        "UPDATE server_requests SET params=?,state='open',resolved_at=NULL WHERE local_id=?",
        JSON.stringify(p),
        id,
      );
      this.store.run(
        "DELETE FROM server_request_answers WHERE request_local_id=?",
        id,
      );
    } else if (old?.state === "open") return;
    else
      id = Number(
        this.store.run(
          "INSERT INTO server_requests(thread_id,turn_id,rpc_id,method,params,state,created_at) VALUES(?,?,?,?,?,'open',?)",
          threadId,
          String(p.turnId ?? ""),
          JSON.stringify(request.id),
          request.method,
          JSON.stringify(p),
          Date.now(),
        ).lastInsertRowid,
      );
    const row = this.store.get<RequestRow>(
      "SELECT * FROM server_requests WHERE local_id=?",
      id,
    );
    if (!row) return;
    const choices = this.choices(row);
    const previous = JSON.parse(row.message_ids) as number[];
    const ids: number[] = [];
    const prompts =
      request.method === "item/tool/requestUserInput"
        ? (request.params as ToolRequestUserInputParams).questions.map((q) => ({
            text: `${q.header}\n${q.question}${q.options?.length ? `\n${q.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`).join("\n")}` : ""}\n${q.isSecret ? SECRET_MARKER : "reply to this message to answer"}`,
            secret: q.isSecret,
            question: q.id,
          }))
        : [
            {
              text: `Approval requested\n${String(p.command ?? p.reason ?? "Review requested permissions or changes in Codex")}${p.permissions ? `\n${JSON.stringify(p.permissions)}` : ""}`,
              secret: false,
              question: undefined,
            },
          ];
    for (const [seq, prompt] of prompts.entries()) {
      const buttons = choices.flatMap((choice, index) =>
        prompt.question && choice.question !== prompt.question
          ? []
          : [
              {
                text:
                  choice.label.length > 30
                    ? `${choice.number ?? index + 1}`
                    : choice.label,
                callback_data: `a:${id}:${index}`,
              },
            ],
      );
      const commandApproval =
        request.method === "item/commandExecution/requestApproval";
      const params = {
        message_thread_id: topic.message_thread_id,
        ...(commandApproval ? { parse_mode: "HTML" } : {}),
        text: commandApproval
          ? commandApprovalHtml(
              request.params as CommandExecutionRequestApprovalParams,
            )
          : prompt.secret
            ? `${truncateText(prompt.text.slice(0, -SECRET_MARKER.length), 4095 - SECRET_MARKER.length)}\n${SECRET_MARKER}`
            : truncateText(prompt.text, 4096),
        reply_markup: {
          inline_keyboard: prompt.secret ? [] : buttons.map((b) => [b]),
        },
      };
      let messageId = previous[seq];
      if (messageId)
        await this.sender.edit(topic.id, messageId, Date.now(), params);
      else {
        const result = await this.sender.send<{ message_id: number }>(
          "request",
          String(id),
          seq,
          topic.id,
          { method: "sendMessage", params },
        );
        messageId = result.message_id;
      }
      ids.push(messageId);
      this.store.transaction(() => {
        this.store.run(
          "UPDATE server_requests SET message_ids=? WHERE local_id=?",
          JSON.stringify(ids),
          id,
        );
        if (prompt.secret)
          this.store.run(
            "INSERT OR IGNORE INTO secret_prompts VALUES(?,?,?)",
            messageId,
            id,
            Date.now(),
          );
      });
    }
    await this.sync.icon(topic.id, "waiting");
  }
  async callback(callback: Callback): Promise<void> {
    if (
      !this.config.telegram.allowed_user_ids.includes(callback.from.id) ||
      callback.message?.chat.id !== this.config.telegram.chat_id
    )
      return;
    const match = /^a:(\d+):(\d+)$/.exec(callback.data ?? "");
    if (!match) return;
    const id = Number(match[1]);
    await this.locks.run(id, async () => {
      const row = this.store.get<RequestRow>(
        "SELECT * FROM server_requests WHERE local_id=?",
        id,
      );
      let text = !row || row.state === "stale" ? "expired" : "already answered";
      if (row?.state === "open") {
        const ids = JSON.parse(row.message_ids) as number[];
        if (!ids.includes(callback.message?.message_id ?? -1))
          text = "this question has expired";
        else {
          const choice = this.choices(row)[Number(match[2])];
          if (choice) {
            if (choice.question && choice.answer !== undefined)
              text = await this.answer(
                row,
                choice.question,
                choice.answer,
                false,
              );
            else {
              this.respond(row, choice.response);
              text = "Answered";
            }
          }
        }
      }
      await this.sender.action(
        "answerCallbackQuery",
        { callback_query_id: callback.id, text },
        1,
      );
    });
  }
  async reply(message: Message): Promise<boolean> {
    if (
      !message.from ||
      !this.config.telegram.allowed_user_ids.includes(message.from.id) ||
      message.chat.id !== this.config.telegram.chat_id ||
      !message.reply_to_message?.message_id
    )
      return false;
    const repliedId = message.reply_to_message.message_id;
    const row = this.store
      .all<RequestRow>(
        "SELECT * FROM server_requests WHERE method='item/tool/requestUserInput'",
      )
      .find((r) => (JSON.parse(r.message_ids) as number[]).includes(repliedId));
    if (!row) return false;
    await this.locks.run(row.local_id, async () => {
      const current = this.store.get<RequestRow>(
        "SELECT * FROM server_requests WHERE local_id=?",
        row.local_id,
      );
      if (!current || current.state !== "open") {
        await this.expired(message);
        return;
      }
      const index = (JSON.parse(current.message_ids) as number[]).indexOf(
        repliedId,
      );
      const question = (
        JSON.parse(current.params) as ToolRequestUserInputParams
      ).questions[index];
      if (!question) return;
      if (question.isSecret) {
        await this.sender.action("deleteMessage", {
          message_id: message.message_id,
        });
        await this.answer(current, question.id, message.text ?? "", true);
      } else await this.answer(current, question.id, message.text ?? "", false);
    });
    return true;
  }
  async secret(update: Update, requestId: number): Promise<void> {
    const message = update.message;
    if (!message) return;
    await this.sender.action("deleteMessage", {
      message_id: message.message_id,
    });
    const row = this.store.get<RequestRow>(
      "SELECT * FROM server_requests WHERE local_id=?",
      requestId,
    );
    if (!row || row.state !== "open") {
      await this.expired(message);
      return;
    }
    await this.locks.run(requestId, async () => {
      const current = this.store.get<RequestRow>(
        "SELECT * FROM server_requests WHERE local_id=?",
        requestId,
      );
      if (current?.state !== "open") {
        await this.expired(message);
        return;
      }
      const index = (JSON.parse(current.message_ids) as number[]).indexOf(
        message.reply_to_message?.message_id ?? -1,
      );
      const question = (
        JSON.parse(current.params) as ToolRequestUserInputParams
      ).questions[index];
      if (!question?.isSecret) {
        await this.expired(message);
        return;
      }
      await this.answer(
        current,
        question.id,
        message.text ?? message.caption ?? "",
        true,
      );
    });
  }
  private async expired(message: Message): Promise<void> {
    await this.sender.send("notice", `expired:${message.message_id}`, 0, null, {
      method: "sendMessage",
      params: {
        message_thread_id: topicThreadId(message) || undefined,
        text: "this question has expired",
      },
    });
  }
  private async answer(
    row: RequestRow,
    question: string,
    value: string,
    secret: boolean,
  ): Promise<string> {
    const key = `${row.local_id}:${question}`;
    if (
      this.secrets.has(key) ||
      this.store.get(
        "SELECT 1 FROM server_request_answers WHERE request_local_id=? AND question_id=?",
        row.local_id,
        question,
      )
    )
      return "already answered";
    if (secret) this.secrets.set(key, value);
    else
      this.store.run(
        "INSERT INTO server_request_answers VALUES(?,?,?)",
        row.local_id,
        question,
        JSON.stringify({ answers: [value] }),
      );
    const questions = (JSON.parse(row.params) as ToolRequestUserInputParams)
      .questions;
    const answers: Record<string, { answers: string[] }> = {};
    for (const q of questions) {
      const memory = this.secrets.get(`${row.local_id}:${q.id}`);
      const stored = this.store.get<{ answer: string }>(
        "SELECT answer FROM server_request_answers WHERE request_local_id=? AND question_id=?",
        row.local_id,
        q.id,
      );
      if (memory !== undefined) answers[q.id] = { answers: [memory] };
      else if (stored) answers[q.id] = JSON.parse(stored.answer);
      else return "Answer saved";
    }
    this.respond(row, { answers });
    for (const q of questions) this.secrets.delete(`${row.local_id}:${q.id}`);
    return "Answered";
  }
  private respond(row: RequestRow, result: unknown): void {
    // Do not replay a response after connection loss: stale requests are reissued.
    this.codex.respond(JSON.parse(row.rpc_id) as number | string, result);
    this.store.run(
      "UPDATE server_requests SET state='resolved',resolved_at=? WHERE local_id=?",
      Date.now(),
      row.local_id,
    );
  }
  async stale(updateUi = true): Promise<void> {
    this.secrets.clear();
    const rows = this.store.all<RequestRow>(
      "SELECT * FROM server_requests WHERE state='open' OR (state='stale' AND resolved_at IS NULL)",
    );
    this.store.run(
      "UPDATE server_requests SET state='stale',resolved_at=NULL WHERE state='open'",
    );
    if (!updateUi) return;
    for (const row of rows) {
      const topic = row.thread_id
        ? this.sync.byThread(row.thread_id)
        : undefined;
      let expired = true;
      for (const id of JSON.parse(row.message_ids) as number[])
        try {
          await this.sender.edit(topic?.id ?? null, id, Date.now(), {
            text: "expired — answer in the Codex app or use /stop",
            reply_markup: { inline_keyboard: [] },
          });
        } catch (error) {
          expired = false;
          console.error("Expire request failed", row.local_id, error);
        }
      if (expired)
        this.store.run(
          "UPDATE server_requests SET resolved_at=? WHERE local_id=? AND state='stale'",
          Date.now(),
          row.local_id,
        );
    }
  }
  resolved(rpcId: number | string): void {
    const row = this.store.get<RequestRow>(
      "SELECT * FROM server_requests WHERE rpc_id=? AND state='open'",
      JSON.stringify(rpcId),
    );
    if (!row) return;
    this.store.run(
      "UPDATE server_requests SET state='resolved',resolved_at=? WHERE local_id=?",
      Date.now(),
      row.local_id,
    );
    for (const key of this.secrets.keys())
      if (key.startsWith(`${row.local_id}:`)) this.secrets.delete(key);
  }
}
