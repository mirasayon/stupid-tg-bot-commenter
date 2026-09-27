import assert from "node:assert/strict";
import { test } from "node:test";
import { AsyncLimiter, PendingStore, RecentKeySet } from "../state.ts";
import type { PendingProposal } from "../state.ts";

test("pending post identity survives recent-cache eviction until expiry", () => {
  const recent = new RecentKeySet(1, 1000);
  const pending = new PendingStore(2, 10_000);
  const item: PendingProposal = {
    id: "id",
    channel: {
      id: { toString: () => "channel" },
    } as PendingProposal["channel"],
    postId: 1,
    postText: "Post",
    channelTitle: "Channel",
    comments: [],
    createdAt: Date.now(),
  };
  pending.set(item);
  recent.hasOrAdd("channel:1");
  recent.hasOrAdd("other:2");
  assert.equal(recent.hasOrAdd("channel:1"), false);
  assert.equal(pending.hasPost("channel", 1), true);
  assert.equal(pending.hasPost("other", 1), false);
  assert.equal(pending.hasPost("channel", 2), false);
  pending.cleanupExpired(item.createdAt + 10_001);
  assert.equal(pending.hasPost("channel", 1), false);
  recent.delete("channel:1");
  assert.equal(recent.hasOrAdd("channel:1"), false);
});

test("AI limiter releases failed jobs and reports active/queued work", async () => {
  const ai = new AsyncLimiter(1);
  const release = Promise.withResolvers<void>();
  const first = ai.run(async () => {
    await release.promise;
    throw new Error("failed");
  });
  const failure = assert.rejects(first, /failed/);
  let secondRan = false;
  const second = ai.run(async () => {
    secondRan = true;
  });
  assert.equal(ai.active, 1);
  assert.equal(ai.queued, 1);
  assert.equal(secondRan, false);
  release.resolve();
  await Promise.all([failure, second]);
  assert.equal(secondRan, true);
  assert.equal(ai.active, 0);
  assert.equal(ai.queued, 0);
});
