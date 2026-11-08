import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
export class BotError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly retryAfter = 0,
  ) {
    super(message);
  }
  get notModified(): boolean {
    return /not[_ ]modified|already closed|already reopened/i.test(
      this.message,
    );
  }
  get topicMissing(): boolean {
    return /message thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(
      this.message,
    );
  }
}
export class BotApi {
  constructor(
    private readonly token: string,
    readonly chatId: number,
    readonly baseUrl = "https://api.telegram.org",
  ) {}
  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    upload?: { field: string; path: string; filename?: string },
    signal?: AbortSignal,
  ): Promise<T> {
    let body: FormData | string;
    let headers: Record<string, string> | undefined;
    const payload = { chat_id: this.chatId, ...params };
    if (upload) {
      if ((await stat(upload.path)).size > 50 * 1024 * 1024)
        throw new BotError(413, "too large for Telegram (50 MB upload limit)");
      body = new FormData();
      for (const [key, value] of Object.entries(payload))
        if (value !== undefined)
          body.append(
            key,
            typeof value === "string" ? value : JSON.stringify(value),
          );
      body.append(
        upload.field,
        new Blob([await readFile(upload.path)]),
        upload.filename ?? basename(upload.path),
      );
    } else {
      body = JSON.stringify(payload);
      headers = { "content-type": "application/json" };
    }
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/bot${this.token}/${method}`, {
        method: "POST",
        body,
        ...(headers ? { headers } : {}),
        signal: AbortSignal.any([
          AbortSignal.timeout(method === "getUpdates" ? 65000 : 60000),
          ...(signal ? [signal] : []),
        ]),
      });
    } catch {
      throw new BotError(0, `Telegram ${method} transport failed`);
    }
    let result: {
      ok: boolean;
      result: T;
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number };
    };
    try {
      result = (await response.json()) as typeof result;
    } catch {
      throw new BotError(
        response.status >= 500 ? response.status : 502,
        `Telegram ${method} returned an invalid JSON response`,
      );
    }
    if (!result.ok)
      throw new BotError(
        result.error_code ?? response.status,
        (result.description ?? "Telegram request failed").replaceAll(
          this.token,
          "[redacted]",
        ),
        result.parameters?.retry_after ?? 0,
      );
    return result.result;
  }
  async download(fileId: string, expectedSize = 0): Promise<Uint8Array> {
    if (expectedSize > 20 * 1024 * 1024)
      throw new BotError(413, "Telegram Bot API download limit is 20 MB");
    const file = await this.call<{ file_path: string; file_size?: number }>(
      "getFile",
      { file_id: fileId },
    );
    if ((file.file_size ?? 0) > 20 * 1024 * 1024)
      throw new BotError(413, "Telegram Bot API download limit is 20 MB");
    const response = await fetch(
      `${this.baseUrl}/file/bot${this.token}/${file.file_path}`,
      { signal: AbortSignal.timeout(120000) },
    );
    if (!response.ok)
      throw new BotError(response.status, "Telegram file download failed");
    const reader = response.body?.getReader();
    if (!reader) throw Error("Empty Telegram download");
    const parts: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 20 * 1024 * 1024) {
        await reader.cancel();
        throw new BotError(413, "Telegram Bot API download limit is 20 MB");
      }
      parts.push(value);
    }
    return Buffer.concat(parts);
  }
}
