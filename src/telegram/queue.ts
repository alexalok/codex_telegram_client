import { setTimeout as sleep } from "node:timers/promises";
import { BotError } from "./api.js";
export type Bucket = "sends" | "edits" | "presence";
export interface Job<T = unknown> {
  lane: 1 | 2 | 3 | 4;
  bucket: Bucket;
  key?: string;
  revision?: number;
  run: () => Promise<T>;
}
interface Entry {
  job: Job;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}
export class SendQueue {
  private jobs: Entry[] = [];
  private running = false;
  private pausedUntil = 0;
  private next: Record<Bucket, number> = { sends: 0, edits: 0, presence: 0 };
  private applied = new Map<string, number>();
  constructor(
    readonly budgets: Record<Bucket, number>,
    private readonly clock = {
      now: () => Date.now(),
      sleep: (ms: number) => sleep(ms),
    },
  ) {}
  add<T>(job: Job<T>): Promise<T | undefined> {
    if (
      job.key &&
      job.revision !== undefined &&
      (this.applied.get(job.key) ?? -1) > job.revision
    )
      return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      if (job.key) {
        this.jobs = this.jobs.filter((entry) => {
          if (entry.job.key !== job.key) return true;
          if ((entry.job.revision ?? 0) > (job.revision ?? 0)) return true;
          entry.resolve(undefined);
          return false;
        });
      }
      this.jobs.push({
        job,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      if (!this.running) {
        this.running = true;
        queueMicrotask(() => void this.pump());
      }
    });
  }
  private async pump(): Promise<void> {
    try {
      while (this.jobs.length) {
        this.jobs.sort((a, b) => a.job.lane - b.job.lane);
        const first = this.jobs[0];
        if (!first) break;
        const wait =
          Math.max(this.pausedUntil, this.next[first.job.bucket]) -
          this.clock.now();
        if (wait > 0) {
          await this.clock.sleep(wait);
          continue;
        }
        const entry = this.jobs.shift();
        if (!entry) continue;
        const { job } = entry;
        if (
          job.key &&
          job.revision !== undefined &&
          (this.applied.get(job.key) ?? -1) > job.revision
        ) {
          entry.resolve(undefined);
          continue;
        }
        this.next[job.bucket] =
          this.clock.now() + 60000 / this.budgets[job.bucket];
        try {
          const result = await job.run();
          if (job.key && job.revision !== undefined)
            this.applied.set(job.key, job.revision);
          entry.resolve(result);
        } catch (error) {
          if (error instanceof BotError && error.code === 429) {
            this.pausedUntil =
              this.clock.now() + Math.max(1, error.retryAfter) * 1000;
            this.jobs.push(entry);
          } else entry.reject(error);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
