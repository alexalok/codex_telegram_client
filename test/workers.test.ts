import assert from "node:assert/strict";
import test from "node:test";
import { KeyedWorkers } from "../src/store/index.js";

test("S26_topic_workers_order_same_topic_without_blocking_other_topics", async () => {
  const workers = new KeyedWorkers();
  let release: () => void = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const events: string[] = [];
  const download = workers.run("A", async () => {
    events.push("A download");
    await blocked;
    events.push("A start returned");
  });
  const steer = workers.run("A", async () => {
    events.push("A steer");
  });
  const text = workers.run("B", async () => {
    events.push("B start");
  });
  await text;
  assert.deepEqual(events, ["A download", "B start"]);
  release();
  await Promise.all([download, steer]);
  assert.deepEqual(events, [
    "A download",
    "B start",
    "A start returned",
    "A steer",
  ]);
});
