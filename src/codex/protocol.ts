import { CodexClient, RpcError } from "./client.js";
import type { QueuedSubmission } from "./generated/v2/QueuedSubmission.js";
import type { ThreadSourceKind } from "./generated/v2/ThreadSourceKind.js";
import type { UserInput } from "./generated/v2/UserInput.js";
export const sourceKinds: ThreadSourceKind[] = [
  "cli",
  "vscode",
  "exec",
  "appServer",
  "unknown",
  "subAgent",
  "subAgentReview",
  "subAgentCompact",
  "subAgentThreadSpawn",
  "subAgentOther",
];
export function absent(error: unknown, threadId: string): boolean {
  return (
    error instanceof RpcError &&
    error.code === -32600 &&
    error.message === `thread not loaded: ${threadId}`
  );
}
export function endedSteer(error: unknown): boolean {
  return (
    error instanceof RpcError &&
    error.code === -32600 &&
    error.message === "no active turn to steer"
  );
}
export function mismatchedSteer(error: unknown): string | undefined {
  if (!(error instanceof RpcError) || error.code !== -32600) return;
  return /^expected active turn id `[^`]+` but found `([^`]+)`$/.exec(
    error.message,
  )?.[1];
}
export interface QueueAdd {
  threadId: string;
  input: UserInput[];
  clientUserMessageId: string;
}
// These methods exist on 0.164.0 but are omitted from generated ClientRequest.
export function queueAdd(
  client: CodexClient,
  params: QueueAdd,
): Promise<{ queuedSubmission: QueuedSubmission }> {
  return client.request("thread/queue/add", params) as Promise<{
    queuedSubmission: QueuedSubmission;
  }>;
}
export function queueList(
  client: CodexClient,
  threadId: string,
): Promise<{ data: QueuedSubmission[]; nextCursor: string | null }> {
  return client.request("thread/queue/list", { threadId }) as Promise<{
    data: QueuedSubmission[];
    nextCursor: string | null;
  }>;
}
