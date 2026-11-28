import "./test-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Api } from "teleproto";
import type { TelegramClient } from "teleproto";
import type { NewMessageEvent } from "teleproto/events/index.d.ts";
import { SettingsStore } from "../settings.ts";
import { AsyncLimiter, PendingStore } from "../state.ts";
import type { PendingProposal } from "../state.ts";
import { RuntimeStats } from "../stats.ts";

const { createPostHandler } = await import("../post-handler.ts");
const channelId = "1234";
const channel = Object.assign(
  Object.create(Api.Channel.prototype) as Api.Channel,
  {
    id: { toString: () => channelId },
    title: "Channel",
    broadcast: true,
  },
);
const comments = ["Лучший вариант", "Второй вариант"];

function post(id: number): NewMessageEvent {
  return {
    isChannel: true,
    message: {
      id,
      out: false,
      replies: { comments: true },
      message: "Текст поста, достаточный для генерации комментария.",
      getChat: async () => channel,
    },
  } as NewMessageEvent;
}

function response(output: { skip: boolean; comments: string[] }): Response {
  return Response.json({
    choices: [{ message: { content: JSON.stringify(output) } }],
  });
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "commenter-posts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(console, "error", () => undefined);
  const settings = await SettingsStore.load(
    "default",
    join(dir, "settings.json"),
  );
  const pending = new PendingStore(10, 60_000);
  const stats = new RuntimeStats();
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    response({ skip: false, comments }),
  );
  const sendMessage = t.mock.fn<TelegramClient["sendMessage"]>(
    async () => ({}) as Api.Message,
  );
  const showProposal = t.mock.fn<
    (item: PendingProposal, note?: string) => Promise<void>
  >(async () => undefined);
  const handle = createPostHandler({
    settings,
    pending,
    stats,
    ai: new AsyncLimiter(1),
    client: { sendMessage },
    isStopping: () => false,
    showProposal,
  });
  return {
    handle,
    settings,
    pending,
    stats,
    fetchMock,
    sendMessage,
    showProposal,
  };
}

test("automatic posting sends only the first option for new eligible posts", async (t) => {
  const f = await fixture(t);
  await f.handle(post(1));
  assert.equal(f.sendMessage.mock.callCount(), 0);
  assert.equal(f.pending.hasPost(channelId, 1), true);
  assert.equal(f.showProposal.mock.callCount(), 1);

  await f.settings.setAutoPost(true);
  await f.handle(post(1));
  await Promise.all([f.handle(post(2)), f.handle(post(2))]);
  await f.handle(post(2));
  assert.equal(f.sendMessage.mock.callCount(), 1);
  assert.deepEqual(f.sendMessage.mock.calls[0]?.arguments, [
    channel,
    { message: comments[0], commentTo: 2, linkPreview: false },
  ]);
  assert.equal(f.showProposal.mock.callCount(), 1);
  assert.equal(f.stats.commentsSent, 1);
  assert.equal(f.stats.autoPostsSent, 1);

  f.fetchMock.mock.mockImplementation(async () =>
    response({ skip: true, comments: [] }),
  );
  await f.handle(post(3));
  assert.equal(f.stats.modelSkips, 1);
  await f.settings.toggleChannel(channelId);
  await f.handle(post(4));
  assert.equal(f.fetchMock.mock.callCount(), 3);
  assert.equal(f.sendMessage.mock.callCount(), 1);
});

test("mode changes and pause during generation keep the current post manual", async (t) => {
  const f = await fixture(t);
  const cases = [
    { enabledAtArrival: false, update: () => f.settings.setAutoPost(true) },
    { enabledAtArrival: true, update: () => f.settings.setAutoPost(false) },
    {
      enabledAtArrival: true,
      update: async () => {
        await f.settings.setAutoPost(false);
        await f.settings.setAutoPost(true);
      },
    },
    {
      enabledAtArrival: true,
      update: async () => {
        await f.settings.pause();
        await f.settings.resume();
      },
    },
    { enabledAtArrival: true, update: () => f.settings.pause() },
  ];
  for (const [index, scenario] of cases.entries()) {
    await f.settings.setAutoPost(scenario.enabledAtArrival);
    const started = Promise.withResolvers<void>();
    const result = Promise.withResolvers<Response>();
    f.fetchMock.mock.mockImplementation(async () => {
      started.resolve();
      return result.promise;
    });
    const handling = f.handle(post(index + 1));
    await started.promise;
    await scenario.update();
    result.resolve(response({ skip: false, comments }));
    await handling;
  }
  assert.equal(f.sendMessage.mock.callCount(), 0);
  assert.equal(f.showProposal.mock.callCount(), cases.length);
});

test("uncertain automatic sends are not repeated even if the approval card fails", async (t) => {
  const f = await fixture(t);
  await f.settings.setAutoPost(true);
  f.sendMessage.mock.mockImplementation(async () => {
    throw new Error("Telegram did not confirm delivery");
  });

  await f.handle(post(1));
  assert.match(
    f.showProposal.mock.calls[0]?.arguments[1] ?? "",
    /Проверьте пост/,
  );
  assert.equal(f.pending.hasPost(channelId, 1), true);
  f.showProposal.mock.mockImplementation(async () => {
    throw new Error("Could not send the approval card");
  });
  await f.handle(post(2));
  await f.handle(post(2));
  assert.equal(f.pending.hasPost(channelId, 2), false);
  assert.equal(f.sendMessage.mock.callCount(), 2);
  assert.equal(f.stats.autoPostFailures, 2);
  assert.equal(f.stats.commentsSent, 0);
});
