import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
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
type Connection = {
  socket: WebSocket;
  ready: boolean;
  closed: boolean;
  openingReject: ((error: Error) => void) | undefined;
  pending: Map<number, Pending>;
};
export type Method = keyof Responses & ClientRequest["method"];
export type Params<M extends Method> = Extract<
  ClientRequest,
  { method: M }
>["params"];
export type CodexEvents = {
  connected: [InitializeResponse];
  disconnected: [];
  notification: [ServerNotification];
  request: [ServerRequest];
  warning: [string];
};
export type ClientOptions = {
  startDaemon?: () => Promise<void>;
  now?: () => number;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  checkVersion?: () => Promise<string | undefined>;
};

const exec = promisify(execFile);
let versionChecked = false;
/** Shared across clients: an installation mismatch is one process-level warning. */
async function checkInstalledVersion(): Promise<string | undefined> {
  if (versionChecked) return;
  versionChecked = true;
  try {
    const [installed, generated] = await Promise.all([
      exec("codex", ["--version"], { timeout: 10000 }),
      // Works from both src/codex and dist/codex in the installed project tree.
      readFile(
        new URL("../../src/codex/generated/VERSION", import.meta.url),
        "utf8",
      ),
    ]);
    if (installed.stdout.trim() !== generated.trim()) {
      return `Codex protocol version mismatch: installed ${installed.stdout.trim()}, generated ${generated.trim()}`;
    }
  } catch (error) {
    return `Could not compare Codex protocol version: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export class CodexClient extends EventEmitter<CodexEvents> {
  private connection: Connection | undefined;
  private serial = 0;
  private stopped = false;
  private versionCheckStarted = false;
  private readonly startDaemon: () => Promise<void>;
  private readonly now: () => number;
  private readonly sleep: (
    milliseconds: number,
    signal: AbortSignal,
  ) => Promise<void>;
  private readonly checkVersion: () => Promise<string | undefined>;
  readonly subscribed = new Set<string>();
  readonly unsubscribedIdleAt = new Map<string, number>();

  constructor(
    readonly path: string,
    options: ClientOptions = {},
  ) {
    super();
    this.startDaemon =
      options.startDaemon ??
      (async () => {
        await exec("codex", ["app-server", "daemon", "start"]);
      });
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ??
      ((milliseconds, signal) => delay(milliseconds, undefined, { signal }));
    this.checkVersion = options.checkVersion ?? checkInstalledVersion;
  }
  get connected(): boolean {
    return (
      this.connection?.ready === true &&
      this.connection.socket.readyState === WebSocket.OPEN
    );
  }

  /** Every termination path uses this before replacing or disposing the socket. */
  private cleanup(
    connection: Connection,
    error: Error = new ConnectionLost(),
  ): void {
    if (connection.closed) return;
    connection.closed = true;
    const wasReady = connection.ready;
    connection.ready = false;
    connection.openingReject?.(error);
    connection.openingReject = undefined;
    for (const pending of connection.pending.values()) pending.reject(error);
    connection.pending.clear();
    if (this.connection === connection) {
      this.connection = undefined;
      this.subscribed.clear();
      this.unsubscribedIdleAt.clear();
      if (wasReady) this.emit("disconnected");
    }
    connection.socket.terminate();
  }

  async connect(): Promise<InitializeResponse> {
    if (this.connection) this.cleanup(this.connection);
    this.stopped = false;
    const socket = new WebSocket(`ws+unix://${this.path}:/`);
    const connection: Connection = {
      socket,
      ready: false,
      closed: false,
      openingReject: undefined,
      pending: new Map(),
    };
    this.connection = connection;
    socket.on("message", (raw) => {
      if (connection.closed || this.connection !== connection) return;
      let frame: Record<string, unknown>;
      try {
        const decoded: unknown = JSON.parse(String(raw));
        if (!decoded || typeof decoded !== "object" || Array.isArray(decoded))
          throw new Error("Invalid frame");
        frame = decoded as Record<string, unknown>;
      } catch {
        this.emit("warning", "Invalid JSON from daemon");
        return;
      }
      if (typeof frame.method === "string") {
        if (frame.id === undefined)
          this.emit("notification", frame as unknown as ServerNotification);
        else this.emit("request", frame as unknown as ServerRequest);
      } else if (typeof frame.id === "number") {
        const pending = connection.pending.get(frame.id);
        if (!pending) return;
        connection.pending.delete(frame.id);
        if (frame.error) {
          const error = frame.error as { code: number; message: string };
          pending.reject(new RpcError(error.code, error.message));
        } else pending.resolve(frame.result);
      }
    });
    socket.on("close", () => this.cleanup(connection));
    socket.on("error", (error) =>
      this.cleanup(connection, connection.ready ? new ConnectionLost() : error),
    );
    let initializeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        connection.openingReject = reject;
        socket.once("open", () => {
          connection.openingReject = undefined;
          resolve();
        });
      });
      const initialization = this.sendRequest(connection, "initialize", {
        clientInfo: {
          name: "codex_telegram_client",
          title: "Telegram",
          version: VERSION,
        },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      initializeTimer = setTimeout(
        () =>
          this.cleanup(
            connection,
            new Error("Codex initialize timed out after 10000 ms"),
          ),
        10000,
      );
      const response = (await initialization) as InitializeResponse;
      clearTimeout(initializeTimer);
      if (connection.closed || this.connection !== connection)
        throw new ConnectionLost();
      await new Promise<void>((resolve, reject) =>
        socket.send(
          JSON.stringify({ jsonrpc: "2.0", method: "initialized" }),
          (error) => (error ? reject(error) : resolve()),
        ),
      );
      if (connection.closed || this.connection !== connection)
        throw new ConnectionLost();
      connection.ready = true;
      this.emit("connected", response);
      if (!this.versionCheckStarted) {
        this.versionCheckStarted = true;
        try {
          const warning = await this.checkVersion();
          if (warning) this.emit("warning", warning);
        } catch (error) {
          this.emit(
            "warning",
            `Could not compare Codex protocol version: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (connection.closed || this.connection !== connection)
        throw new ConnectionLost();
      return response;
    } catch (error) {
      this.cleanup(
        connection,
        error instanceof Error ? error : new ConnectionLost(),
      );
      throw error;
    } finally {
      clearTimeout(initializeTimer);
    }
  }

  call<M extends Method>(method: M, params: Params<M>): Promise<Responses[M]> {
    return this.request(method, params) as Promise<Responses[M]>;
  }
  /** Narrow adapters for daemon-only methods live separately from generated methods. */
  request(method: string, params: unknown): Promise<unknown> {
    if (!this.connected || !this.connection)
      return Promise.reject(new ConnectionLost());
    return this.sendRequest(this.connection, method, params);
  }
  private sendRequest(
    connection: Connection,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    if (connection.closed || connection.socket.readyState !== WebSocket.OPEN)
      return Promise.reject(new ConnectionLost());
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      connection.pending.set(id, { resolve, reject });
      connection.socket.send(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        (error) => {
          if (error) this.cleanup(connection);
        },
      );
    });
  }
  respond(
    id: number | string,
    result?: unknown,
    error?: { code: number; message: string },
  ): void {
    if (!this.connected || !this.connection) throw new ConnectionLost();
    const connection = this.connection;
    connection.socket.send(
      JSON.stringify(
        error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result },
      ),
      (failure) => {
        if (failure) this.cleanup(connection);
      },
    );
  }
  async resume(threadId: string) {
    const connection = this.connection;
    const result = await this.call("thread/resume", {
      threadId,
      excludeTurns: true,
    });
    if (connection !== this.connection || !this.connected)
      throw new ConnectionLost();
    this.subscribed.add(threadId);
    this.unsubscribedIdleAt.delete(threadId);
    return result;
  }
  async reconnect(
    signal: AbortSignal,
    onDowntime: (down: boolean) => Promise<void>,
  ): Promise<void> {
    if (signal.aborted || this.stopped) return;
    let wait = 1000;
    const since = this.now();
    let notified = false;
    let started = false;
    const abort = () => this.close();
    const notice = async (down: boolean) => {
      try {
        await onDowntime(down);
      } catch (error) {
        this.emit(
          "warning",
          `Downtime notice failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      while (!signal.aborted && !this.stopped) {
        let failure: unknown;
        try {
          await this.connect();
        } catch (error) {
          failure = error;
        }
        if (signal.aborted || this.stopped) return;
        if (!failure) {
          if (notified) await notice(false);
          return;
        }
        this.emit(
          "warning",
          failure instanceof Error ? failure.message : "Connection failed",
        );
        if (!started) {
          started = true;
          try {
            await this.startDaemon();
          } catch {
            this.emit("warning", "Daemon auto-start failed");
          }
        }
        if (signal.aborted || this.stopped) return;
        if (!notified && this.now() - since >= 300000) {
          notified = true;
          await notice(true);
        }
        if (signal.aborted || this.stopped) return;
        try {
          await this.sleep(wait, signal);
        } catch (error) {
          if (signal.aborted || this.stopped) return;
          throw error;
        }
        wait = Math.min(60000, wait * 2);
      }
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  close(): void {
    this.stopped = true;
    if (this.connection) this.cleanup(this.connection);
  }
}
