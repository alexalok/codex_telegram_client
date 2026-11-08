import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import WebSocket from "ws";
import { VERSION } from "../version.js";
import type { ClientRequest } from "./generated/ClientRequest.js";
import type { InitializeResponse } from "./generated/InitializeResponse.js";
import type { ServerNotification } from "./generated/ServerNotification.js";
import type { ServerRequest } from "./generated/ServerRequest.js";
import type { Responses } from "./responses.js";

export class ConnectionLost extends Error {
  constructor() {
    super("Codex connection lost");
  }
}
export class RpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};
export type Method = keyof Responses & ClientRequest["method"];
export type Params<M extends Method> = Extract<
  ClientRequest,
  { method: M }
>["params"];
export class CodexClient extends EventEmitter {
  private socket: WebSocket | undefined;
  private serial = 0;
  private pending = new Map<number, Pending>();
  private stopped = false;
  readonly subscribed = new Set<string>();
  readonly unsubscribedIdleAt = new Map<string, number>();
  constructor(readonly path: string) {
    super();
  }
  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }
  async connect(): Promise<InitializeResponse> {
    if (this.socket) this.close();
    this.stopped = false;
    const socket = new WebSocket(`ws+unix://${this.path}:/`);
    this.socket = socket;
    socket.on("message", (raw) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        this.emit("warning", "Invalid JSON from daemon");
        return;
      }
      if (typeof frame.method === "string") {
        this.emit(
          frame.id === undefined ? "notification" : "request",
          frame as unknown as ServerNotification | ServerRequest,
        );
      } else if (typeof frame.id === "number") {
        const pending = this.pending.get(frame.id);
        if (!pending) return;
        this.pending.delete(frame.id);
        if (frame.error) {
          const error = frame.error as { code: number; message: string };
          pending.reject(new RpcError(error.code, error.message));
        } else pending.resolve(frame.result);
      }
    });
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.subscribed.clear();
      this.unsubscribedIdleAt.clear();
      for (const p of this.pending.values()) p.reject(new ConnectionLost());
      this.pending.clear();
      this.emit("disconnected");
    });
    socket.on("error", () => {
      /* close rejects outstanding requests; opening errors are awaited below. */
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const response = await this.call("initialize", {
      clientInfo: {
        name: "codex_telegram_client",
        title: "Telegram",
        version: VERSION,
      },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));
    this.emit("connected", response);
    return response;
  }
  call<M extends Method>(method: M, params: Params<M>): Promise<Responses[M]> {
    return this.request(method, params) as Promise<Responses[M]>;
  }
  /** Narrow adapters for daemon-only methods live separately from generated methods. */
  request(method: string, params: unknown): Promise<unknown> {
    if (!this.connected) return Promise.reject(new ConnectionLost());
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket?.send(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        (error) => {
          if (error) {
            this.pending.delete(id);
            reject(new ConnectionLost());
          }
        },
      );
    });
  }
  respond(
    id: number | string,
    result?: unknown,
    error?: { code: number; message: string },
  ): void {
    if (!this.connected) throw new ConnectionLost();
    this.socket?.send(
      JSON.stringify(
        error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result },
      ),
    );
  }
  async resume(threadId: string) {
    const result = await this.call("thread/resume", {
      threadId,
      excludeTurns: true,
    });
    this.subscribed.add(threadId);
    this.unsubscribedIdleAt.delete(threadId);
    return result;
  }
  async reconnect(
    signal: AbortSignal,
    onDowntime: (down: boolean) => Promise<void>,
  ): Promise<void> {
    let wait = 1000;
    const since = Date.now();
    let notified = false;
    let started = false;
    while (!signal.aborted && !this.stopped) {
      try {
        await this.connect();
        if (notified) await onDowntime(false);
        return;
      } catch (error) {
        this.emit(
          "warning",
          error instanceof Error ? error.message : "Connection failed",
        );
        if (!started) {
          started = true;
          try {
            await promisify(execFile)("codex", [
              "app-server",
              "daemon",
              "start",
            ]);
          } catch {
            this.emit("warning", "Daemon auto-start failed");
          }
        }
        if (!notified && Date.now() - since >= 300000) {
          notified = true;
          await onDowntime(true);
        }
        await delay(wait, undefined, { signal });
        wait = Math.min(60000, wait * 2);
      }
    }
  }
  close(): void {
    this.stopped = true;
    this.socket?.close();
  }
}
