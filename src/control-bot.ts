import { Bot, InlineKeyboard } from "grammy";
import type { TelegramClient } from "teleproto";
import { config } from "./config.js";
import { generateComments } from "./generator.js";
import type { PendingProposal } from "./state.js";
import { PendingStore } from "./state.js";
import { compactWhitespace, errorMessage, escapeHtml } from "./utils.js";

function compact(value: string, max = 900): string {
  const clean = compactWhitespace(value);
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function proposalKeyboard(item: PendingProposal): InlineKeyboard {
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

function proposalText(item: PendingProposal): string {
  const options = item.comments
    .map(
      (comment, index) =>
        `<b>${index + 1}.</b> ${escapeHtml(comment)}`,
    )
    .join("\n\n");

  return [
    `<b>${escapeHtml(item.channelTitle)}</b>`,
    "",
    `<blockquote>${escapeHtml(compact(item.postText))}</blockquote>`,
    "",
    options,
  ].join("\n");
}

async function removeKeyboard(ctx: {
  editMessageReplyMarkup: () => Promise<unknown>;
}): Promise<void> {
  await ctx.editMessageReplyMarkup().catch(() => undefined);
}

export function createControlBot(
  client: TelegramClient,
  store: PendingStore,
): Bot {
  const bot = new Bot(config.controlBotToken);
  const busy = new Set<string>();

  bot.use(async (ctx, next) => {
    if (ctx.from?.id !== config.ownerUserId) return;
    await next();
  });

  bot.command("start", async (ctx) => {
    await ctx.reply(
      "Готово. Я присылаю варианты к новым постам, а публикация происходит только после нажатия 1 / 2 / 3.",
    );
  });

  bot.command("status", async (ctx) => {
    await ctx.reply(`Ожидают решения: ${store.size}`);
  });

  bot.callbackQuery(/^send:([^:]+):(\d)$/, async (ctx) => {
    const id = ctx.match[1];
    const indexRaw = ctx.match[2];
    if (!id || indexRaw === undefined) return;

    if (busy.has(id)) {
      await ctx.answerCallbackQuery({ text: "Уже обрабатывается" });
      return;
    }

    busy.add(id);
    const item = store.take(id);

    try {
      if (!item) {
        await ctx.answerCallbackQuery({ text: "Уже неактуально" });
        return;
      }

      const comment = item.comments[Number(indexRaw)];
      if (!comment) {
        store.set(item);
        await ctx.answerCallbackQuery({ text: "Вариант не найден" });
        return;
      }

      await ctx.answerCallbackQuery({ text: "Отправляю…" });
      await client.sendMessage(item.channel, {
        message: comment,
        commentTo: item.postId,
        linkPreview: false,
      });

      await ctx.editMessageText(
        `${proposalText(item)}\n\n<b>Отправлено:</b> ${escapeHtml(comment)}`,
        { parse_mode: "HTML" },
      );
      await removeKeyboard(ctx);
    } catch (error) {
      if (item) store.set(item);
      console.error(`[control] send failed: ${errorMessage(error)}`);
      await ctx.reply(
        "Не получилось отправить комментарий. Возможно, комментарии уже закрыты или Telegram ограничил действие.",
      );
    } finally {
      busy.delete(id);
    }
  });

  bot.callbackQuery(/^regen:([^:]+)$/, async (ctx) => {
    const id = ctx.match[1];
    if (!id) return;

    if (busy.has(id)) {
      await ctx.answerCallbackQuery({ text: "Уже обрабатывается" });
      return;
    }

    const item = store.get(id);
    if (!item) {
      await ctx.answerCallbackQuery({ text: "Уже неактуально" });
      return;
    }

    busy.add(id);
    await ctx.answerCallbackQuery({ text: "Генерирую…" });

    try {
      const generated = await generateComments({
        channelTitle: item.channelTitle,
        postText: item.postText,
        previous: item.comments,
      });

      if (generated.comments.length === 0) {
        store.delete(id);
        await ctx.editMessageText(
          `${proposalText(item)}\n\n<b>Пропущено:</b> ${escapeHtml(generated.skipReason ?? "неподходящий пост")}`,
          { parse_mode: "HTML" },
        );
        await removeKeyboard(ctx);
        return;
      }

      item.comments = generated.comments;
      store.set(item);
      await ctx.editMessageText(proposalText(item), {
        parse_mode: "HTML",
        reply_markup: proposalKeyboard(item),
      });
    } catch (error) {
      console.error(
        `[control] regeneration failed: ${errorMessage(error)}`,
      );
      await ctx.reply("Не удалось сгенерировать новые варианты.");
    } finally {
      busy.delete(id);
    }
  });

  bot.callbackQuery(/^skip:([^:]+)$/, async (ctx) => {
    const id = ctx.match[1];
    if (!id) return;

    store.delete(id);
    await ctx.answerCallbackQuery({ text: "Пропущено" });
    await removeKeyboard(ctx);
  });

  bot.catch((error) => {
    console.error(`[control] ${errorMessage(error.error)}`);
  });

  return bot;
}

export async function sendProposal(
  bot: Bot,
  item: PendingProposal,
): Promise<void> {
  await bot.api.sendMessage(config.ownerUserId, proposalText(item), {
    parse_mode: "HTML",
    reply_markup: proposalKeyboard(item),
  });
}
