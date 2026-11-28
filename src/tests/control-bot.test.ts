import "./test-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { Update } from "grammy/types";
import { Api } from "teleproto";
import type { TelegramClient } from "teleproto";
import { SettingsStore } from "../settings.ts";
import { AsyncLimiter, PendingStore } from "../state.ts";
import type { PendingProposal } from "../state.ts";
import { RuntimeStats } from "../stats.ts";

const { createControlBot } = await import("../control-bot.ts");
const user = { id: 123, is_bot: false, first_name: "Owner" };
const chat = { id: 123, type: "private" as const, first_name: "Owner" };
const comments = ["Первый вариант", "Второй вариант", "Третий вариант"];

function callback(data: string): Update {
  return {
    update_id: 1,
    callback_query: {
      id: "callback",
      from: user,
      chat_instance: "chat",
      data,
      message: { message_id: 1, date: 1, chat, text: "Proposal" },
    },
  };
}

function command(text: string, owner = true, privateChat = true): Update {
  return {
    update_id: 2,
    message: {
      message_id: 2,
      date: 1,
      from: { ...user, id: owner ? 123 : 456 },
      chat: privateChat ? chat : { id: -123, type: "group", title: "Group" },
      text,
      entities: [
        { type: "bot_command", offset: 0, length: text.split(" ")[0]!.length },
      ],
    },
  };
}

async function fixture(t: TestContext, channels: Api.Channel[] = []) {
  const dir = await mkdtemp(join(tmpdir(), "commenter-control-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(console, "error", () => undefined);
  const settings = await SettingsStore.load(
    "default",
    join(dir, "settings.json"),
  );
  const store = new PendingStore(10, 60_000);
  const ai = new AsyncLimiter(1);
  const stats = new RuntimeStats();
  const send = t.mock.fn(
    async () => ({}) as Awaited<ReturnType<TelegramClient["sendMessage"]>>,
  );
  const control = createControlBot(
    {
      sendMessage: send,
      getDialogs: async () => channels.map((entity) => ({ entity })) as never,
    },
    store,
    settings,
    ai,
    stats,
  );
  control.bot.botInfo = {
    id: 321,
    is_bot: true,
    first_name: "Bot",
    username: "test_bot",
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: false,
    allows_users_to_create_topics: false,
    can_manage_bots: false,
    supports_join_request_queries: false,
    supports_guest_queries: false,
    needs_inline_query_location: false,
    has_topic_sidebar: false,
  };
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  let failEdits = false;
  let failAnswers = false;
  control.bot.api.config.use(async (_prev, method, payload) => {
    calls.push({
      method,
      payload: payload as unknown as Record<string, unknown>,
    });
    if (failEdits && method === "editMessageText") throw new Error("UI failed");
    if (failAnswers && method === "answerCallbackQuery")
      throw new Error("Answer expired");
    // These handlers do not consume Telegram's result payload.
    return { ok: true, result: true } as never;
  });
  const item: PendingProposal = {
    id: "proposal",
    channel: { id: { toString: () => "1234" } } as PendingProposal["channel"],
    postId: 1,
    postText: "Some post",
    channelTitle: "Channel",
    comments,
    createdAt: Date.now(),
  };
  store.set(item);
  const handle = async (update: Update): Promise<void> => {
    await control.bot.handleUpdate(update);
    await control.drain();
  };
  return {
    ...control,
    handle,
    store,
    settings,
    stats,
    ai,
    calls,
    send,
    item,
    failEdits: () => {
      failEdits = true;
    },
    failAnswers: () => {
      failAnswers = true;
    },
  };
}

test("only owner private commands change settings; style and pause apply immediately", async (t) => {
  const f = await fixture(t);
  await f.handle(command("/pause", false));
  await f.handle(command("/pause", true, false));
  assert.equal(f.settings.isPaused(), false);
  assert.equal(f.calls.length, 0);
  await f.handle(command("/pause"));
  assert.equal(f.settings.isPaused(), true);
  await f.handle(command("/style Новый стиль"));
  assert.equal(f.settings.getCommentStyle(), "Новый стиль");
  await f.handle(command("/status"));
  const status = String(f.calls.at(-1)?.payload.text);
  assert.match(status, /пауза/);
  assert.match(status, /test\/model/);
  assert.ok(!status.includes("test-api-key"));
  await f.handle(command("/style reset"));
  await f.handle(command("/resume"));
  assert.equal(f.settings.getCommentStyle(), "default");
  assert.equal(f.settings.isPaused(), false);
});

test("only the owner can change automatic posting from a private chat", async (t) => {
  const f = await fixture(t);
  await f.handle(command("/autopost on", false));
  await f.handle(command("/autopost on", true, false));
  assert.equal(f.settings.isAutoPostEnabled(), false);
  assert.equal(f.calls.length, 0);

  await f.handle(command("/autopost on"));
  assert.equal(f.settings.isAutoPostEnabled(), true);
  await f.handle(command("/settings"));
  assert.match(String(f.calls.at(-1)?.payload.text), /Автопубликация включена/);
  await f.handle(command("/autopost typo"));
  assert.equal(f.settings.isAutoPostEnabled(), true);

  await f.handle(command("/autopost off"));
  assert.equal(f.settings.isAutoPostEnabled(), false);
  await f.handle(command("/status"));
  assert.match(
    String(f.calls.at(-1)?.payload.text),
    /Автопубликация выключена/,
  );
  assert.equal(f.send.mock.callCount(), 0);
});

test("channel controls persist selection and prevent sending disabled proposals", async (t) => {
  const channel = Object.assign(
    Object.create(Api.Channel.prototype) as Api.Channel,
    {
      id: { toString: () => "1234" },
      title: "Channel",
      broadcast: true,
    },
  );
  const f = await fixture(t, [channel]);
  await f.handle(command("/channels", false));
  assert.equal(f.calls.length, 0);
  await f.handle(command("/channels"));
  assert.match(
    JSON.stringify(f.calls.at(-1)?.payload.reply_markup),
    /✅ Channel/,
  );
  await f.handle(callback("channel:1234:0"));
  assert.equal(f.settings.isChannelEnabled("1234"), false);
  await f.handle(callback("send:proposal:0"));
  await f.handle(callback("regen:proposal"));
  assert.equal(f.send.mock.callCount(), 0);
  assert.equal(f.stats.regenerations, 0);
  assert.equal(f.store.size, 1);
  await f.handle(callback("channel:1234:0"));
  await f.handle(callback("send:proposal:0"));
  assert.equal(f.send.mock.callCount(), 1);
});

test("successful sends stay consumed even when Telegram UI edits fail", async (t) => {
  const f = await fixture(t);
  f.failEdits();
  f.failAnswers();
  await f.settings.pause();
  await f.handle(callback("send:proposal:0"));
  assert.equal(f.stats.commentsSent, 1);
  assert.equal(f.store.size, 0);
  await f.handle(callback("send:proposal:0"));
  assert.equal(f.send.mock.callCount(), 1);
});

test("failed sends restore usable controls without extra messages", async (t) => {
  const f = await fixture(t);
  f.send.mock.mockImplementation(async () => {
    throw new Error("Send failed");
  });
  await f.handle(callback("send:proposal:0"));
  assert.deepEqual(f.store.get("proposal")?.comments, comments);
  assert.equal(f.stats.commentsSent, 0);
  assert.ok(
    f.calls.some(
      (c) => c.method === "editMessageText" && c.payload.reply_markup,
    ),
  );
  assert.ok(!f.calls.some((c) => c.method === "sendMessage"));
});

test("busy operations reject duplicate send/skip and leave status responsive", async (t) => {
  const f = await fixture(t);
  const release =
    Promise.withResolvers<Awaited<ReturnType<TelegramClient["sendMessage"]>>>();
  f.send.mock.mockImplementation(() => release.promise);
  await f.bot.handleUpdate(callback("send:proposal:0"));
  await f.bot.handleUpdate(callback("skip:proposal"));
  await f.bot.handleUpdate(callback("send:proposal:1"));
  await f.bot.handleUpdate(command("/status"));
  assert.ok(f.calls.some((c) => c.method === "sendMessage"));
  release.resolve({} as Awaited<ReturnType<TelegramClient["sendMessage"]>>);
  await f.drain();
  assert.equal(f.send.mock.callCount(), 1);
  assert.equal(f.stats.manualSkips, 0);
  assert.ok(f.calls.some((c) => c.payload.text === "Уже обрабатывается"));
});

test("regeneration shares queue limits and retains old options on AI or edit failure", async (t) => {
  const f = await fixture(t);
  const release = Promise.withResolvers<void>();
  const active = f.ai.run(() => release.promise);
  const queued = f.ai.run(async () => undefined);
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({}, { status: 400 }),
  );
  await f.handle(callback("regen:proposal"));
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(f.stats.regenerations, 0);
  release.resolve();
  await Promise.all([active, queued]);
  await f.handle(callback("regen:proposal"));
  assert.equal(f.stats.regenerationFailures, 1);
  assert.deepEqual(f.store.get("proposal")?.comments, comments);
  fetchMock.mock.mockImplementation(async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              skip: false,
              comments: ["Новый первый", "Новый второй", "Новый третий"],
            }),
          },
        },
      ],
    }),
  );
  f.failEdits();
  await f.handle(callback("regen:proposal"));
  assert.deepEqual(f.store.get("proposal")?.comments, comments);
  assert.equal(f.ai.active, 0);
});

test("regeneration shows only the available numbered choices", async (t) => {
  const f = await fixture(t);
  const options = ["Один достойный вариант"];
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({ skip: false, comments: options }),
          },
        },
      ],
    }),
  );

  await f.handle(callback("regen:proposal"));

  const edit = f.calls.find((call) => call.method === "editMessageText");
  assert.match(
    String(edit?.payload.text),
    /<b>1\.<\/b> Один достойный вариант/,
  );
  const keyboard = edit?.payload.reply_markup as {
    inline_keyboard: unknown[][];
  };
  assert.deepEqual(keyboard.inline_keyboard[0], [
    { text: "1", callback_data: "send:proposal:0" },
  ]);
  assert.deepEqual(f.store.get("proposal")?.comments, options);

  await f.handle(callback("send:proposal:2"));
  assert.equal(f.send.mock.callCount(), 0);
  await f.handle(callback("send:proposal:0"));
  assert.equal(f.send.mock.callCount(), 1);
  assert.equal(f.stats.commentsSent, 1);
});
