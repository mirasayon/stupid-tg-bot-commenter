import { randomUUID } from "node:crypto";
import { Bot, InlineKeyboard } from "grammy";
import { Api, type TelegramClient } from "teleproto";
import { NewMessage, type NewMessageEvent } from "teleproto/events";
import { config } from "./config.js";
import { generateComments } from "./generator.js";
import { createUserClient } from "./telegram.js";

type Pending = {
  id: string;
  channel: Api.Channel;
  postId: number;
  postText: string;
  channelTitle: string;
  comments: string[];
  createdAt: number;
};

const pending = new Map<string, Pending>();
const seen = new Set<string>();

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function compact(text: string, max = 900): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function channelKey(channel: Api.Channel, postId: number): string {
  return `${channel.id.toString()}:${postId}`;
}

function proposalKeyboard(item: Pending): InlineKeyboard {
  const keyboard = new InlineKeyboard()
    .text("1", `send:${item.id}:0`)
    .text("2", `send:${item.id}:1`)
    .text("3", `send:${item.id}:2`)
    .row()
    .text("↻ Ещё", `regen:${item.id}`)
    .text("Пропустить", `skip:${item.id}`);

  if (item.channel.username) {
    keyboard.row().url(
      "Открыть пост",
      `https://t.me/${item.channel.username}/${item.postId}`,
    );
  }

  return keyboard;
}

function proposalText(item: Pending): string {
  const options = item.comments
    .map((comment, index) => `<b>${index + 1}.</b> ${escapeHtml(comment)}`)
    .join("\n\n");

  return [
    `<b>${escapeHtml(item.channelTitle)}</b>`,
    "",
    `<blockquote>${escapeHtml(compact(item.postText))}</blockquote>`,
    "",
    options,
  ].join("\n");
}

async function sendApprovedComment(
  client: TelegramClient,
  item: Pending,
  comment: string,
): Promise<void> {
  await client.sendMessage(item.channel, {
    message: comment,
    commentTo: item.postId,
    linkPreview: false,
  });
}

async function main(): Promise<void> {
  const userClient = createUserClient();
  await userClient.connect();
  const me = await userClient.getMe();

  const controlBot = new Bot(config.controlBotToken);

  controlBot.use(async (ctx, next) => {
    if (ctx.from?.id !== config.ownerUserId) return;
    await next();
  });

  controlBot.command("start", async (ctx) => {
    await ctx.reply(
      "Готово. Я буду присылать сюда варианты комментариев к новым постам из каналов аккаунта. Публикация — только после нажатия кнопки.",
    );
  });

  controlBot.command("status", async (ctx) => {
    await ctx.reply(`Pending: ${pending.size}\nSeen this run: ${seen.size}`);
  });

  controlBot.callbackQuery(/^send:([^:]+):(\d)$/, async (ctx) => {
    const [, id, indexRaw] = ctx.match;
    const item = pending.get(id);
    const index = Number(indexRaw);

    if (!item) {
      await ctx.answerCallbackQuery({ text: "Уже неактуально" });
      return;
    }

    const comment = item.comments[index];
    if (!comment) {
      await ctx.answerCallbackQuery({ text: "Вариант не найден" });
      return;
    }

    await ctx.answerCallbackQuery({ text: "Отправляю…" });

    try {
      await sendApprovedComment(userClient, item, comment);
      pending.delete(item.id);
      await ctx.editMessageText(
        `${proposalText(item)}\n\n<b>Отправлено:</b> ${escapeHtml(comment)}`,
        { parse_mode: "HTML" },
      );
    } catch (error) {
      console.error("Failed to send approved comment:", error);
      await ctx.reply(
        "Не получилось отправить комментарий. Возможно, комментарии закрыты, нужно вступить в discussion-группу или Telegram включил ограничение.",
      );
    }
  });

  controlBot.callbackQuery(/^regen:([^:]+)$/, async (ctx) => {
    const [, id] = ctx.match;
    const item = pending.get(id);

    if (!item) {
      await ctx.answerCallbackQuery({ text: "Уже неактуально" });
      return;
    }

    await ctx.answerCallbackQuery({ text: "Генерирую…" });

    try {
      const generated = await generateComments(item.postText, item.comments);
      if (generated.comments.length === 0) {
        pending.delete(item.id);
        await ctx.editMessageText(
          `${proposalText(item)}\n\n<b>Пропущено:</b> ${escapeHtml(generated.skipReason ?? "неподходящий пост")}`,
          { parse_mode: "HTML" },
        );
        return;
      }

      item.comments = generated.comments;
      await ctx.editMessageText(proposalText(item), {
        parse_mode: "HTML",
        reply_markup: proposalKeyboard(item),
      });
    } catch (error) {
      console.error("Regeneration failed:", error);
      await ctx.reply("Не удалось сгенерировать новые варианты.");
    }
  });

  controlBot.callbackQuery(/^skip:([^:]+)$/, async (ctx) => {
    const [, id] = ctx.match;
    const item = pending.get(id);
    if (item) pending.delete(id);
    await ctx.answerCallbackQuery({ text: "Пропущено" });
    await ctx.editMessageReplyMarkup().catch(() => undefined);
  });

  controlBot.catch((error) => {
    console.error("Control bot error:", error.error);
  });

  userClient.addEventHandler(async (event: NewMessageEvent) => {
    try {
      const message = event.message;
      if (!event.isChannel || message.out) return;

      const chat = await message.getChat();
      if (!(chat instanceof Api.Channel) || !chat.broadcast) return;

      const postText = message.message?.trim() ?? "";
      if (postText.length < config.minPostChars) return;

      const replies = message.replies;
      if (!replies || !("comments" in replies) || replies.comments !== true) return;

      const key = channelKey(chat, message.id);
      if (seen.has(key)) return;
      seen.add(key);

      const generated = await generateComments(postText);
      if (generated.comments.length === 0) {
        console.log(
          `[skip] ${chat.title}: ${generated.skipReason ?? "model chose to skip"}`,
        );
        return;
      }

      while (pending.size >= config.maxPending) {
        const oldest = [...pending.values()].sort(
          (a, b) => a.createdAt - b.createdAt,
        )[0];
        if (!oldest) break;
        pending.delete(oldest.id);
      }

      const item: Pending = {
        id: randomUUID(),
        channel: chat,
        postId: message.id,
        postText,
        channelTitle: chat.title,
        comments: generated.comments,
        createdAt: Date.now(),
      };

      pending.set(item.id, item);

      await controlBot.api.sendMessage(config.ownerUserId, proposalText(item), {
        parse_mode: "HTML",
        reply_markup: proposalKeyboard(item),
      });
    } catch (error) {
      console.error("Channel post handler failed:", error);
    }
  }, new NewMessage({ incoming: true }));

  console.log(
    `User session connected as ${"username" in me && me.username ? `@${me.username}` : me.id.toString()}`,
  );
  console.log("Listening to new posts from all subscribed broadcast channels…");

  const botPromise = controlBot.start({
    onStart: (info) => console.log(`Control bot started: @${info.username}`),
  });

  const stop = async (signal: string) => {
    console.log(`\n${signal}: shutting down…`);
    controlBot.stop();
    await userClient.disconnect();
  };

  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));

  await botPromise;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
