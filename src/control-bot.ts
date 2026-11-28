import { Bot, InlineKeyboard } from "grammy";
import { Api } from "teleproto";
import type { TelegramClient } from "teleproto";
import { config } from "./config.ts";
import { generateComments } from "./generator.ts";
import { SettingsStore, StyleValidationError } from "./settings.ts";
import type { PendingProposal } from "./state.ts";
import { AsyncLimiter, PendingStore } from "./state.ts";
import type { RuntimeStats } from "./stats.ts";
import { sendComment } from "./telegram.ts";
import { compactWhitespace, errorMessage, escapeHtml } from "./utils.ts";

function compact(value: string, max = 900): string {
  const clean = compactWhitespace(value);
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function proposalKeyboard(item: PendingProposal): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  for (const index of item.comments.keys()) {
    keyboard.text(String(index + 1), `send:${item.id}:${index}`);
  }
  keyboard
    .row()
    .text("↻ Ещё", `regen:${item.id}`)
    .text("Пропустить", `skip:${item.id}`);

  if (item.channel.username) {
    keyboard
      .row()
      .url(
        "Открыть пост",
        `https://t.me/${item.channel.username}/${item.postId}`,
      );
  }
  return keyboard;
}

function proposalText(item: PendingProposal, note?: string): string {
  const options = item.comments
    .map((comment, index) => `<b>${index + 1}.</b> ${escapeHtml(comment)}`)
    .join("\n\n");
  return [
    `<b>${escapeHtml(compact(item.channelTitle, 200))}</b>`,
    "",
    `<blockquote>${escapeHtml(compact(item.postText))}</blockquote>`,
    "",
    options,
    ...(note ? ["", escapeHtml(note)] : []),
  ].join("\n");
}

const help = [
  "Чтобы опубликовать комментарий, нажми кнопку с его номером.",
  "/status — состояние и счётчики",
  "/settings — текущие настройки",
  "/autopost — режим публикации",
  "/autopost on — включить автопубликацию",
  "/autopost off — вернуть ручное подтверждение",
  "/channels — включить или отключить каналы",
  "/style — текущий стиль",
  "/style <текст> — изменить стиль",
  "/style reset — вернуть стиль по умолчанию",
  "/pause — приостановить новые посты",
  "/resume — возобновить",
  "/help — команды",
].join("\n");

export async function registerCommands(bot: Bot): Promise<void> {
  await bot.api.setMyCommands(
    [
      { command: "start", description: "Начать" },
      { command: "status", description: "Состояние и счётчики" },
      { command: "settings", description: "Текущие настройки" },
      { command: "autopost", description: "Режим публикации" },
      { command: "channels", description: "Выбрать каналы" },
      { command: "style", description: "Посмотреть или изменить стиль" },
      { command: "pause", description: "Приостановить новые посты" },
      { command: "resume", description: "Возобновить новые посты" },
      { command: "help", description: "Список команд" },
    ],
    { scope: { type: "chat", chat_id: config.ownerUserId } },
  );
}

export function createControlBot(
  client: Pick<TelegramClient, "sendMessage" | "getDialogs">,
  store: PendingStore,
  settings: SettingsStore,
  ai: AsyncLimiter,
  stats: RuntimeStats,
): { bot: Bot; drain: () => Promise<void> } {
  const bot = new Bot(config.controlBotToken);
  const busy = new Set<string>();
  const operations = new Set<Promise<void>>();
  const state = (): string => (settings.isPaused() ? "пауза" : "работает");
  const autoPostState = (): string =>
    settings.isAutoPostEnabled() ? "включена" : "выключена";
  const styleSource = (): string =>
    settings.isCustomStyle() ? "свой" : "по умолчанию";

  bot.use(async (ctx, next) => {
    if (ctx.from?.id !== config.ownerUserId || ctx.chat?.type !== "private") {
      if (ctx.callbackQuery)
        await ctx.answerCallbackQuery().catch(() => undefined);
      return;
    }
    await next();
  });

  // Only owner updates reach here. Keep commands and callback answers responsive
  // while generation or Telegram sends run; drain these operations on shutdown.
  bot.use((_ctx, next) => {
    const operation = next().catch((error: unknown) => {
      console.error(`[control] ${errorMessage(error)}`);
    });
    operations.add(operation);
    void operation.then(() => operations.delete(operation));
  });

  bot.command("start", async (ctx) => {
    await registerCommands(bot).catch((error) => {
      console.warn(
        `[control] command menu registration failed: ${errorMessage(error)}`,
      );
    });
    await ctx.reply(help);
  });
  bot.command("help", (ctx) => ctx.reply(help));

  const loadChannels = async () => {
    const dialogs = await client.getDialogs({});
    return dialogs
      .map((dialog) => dialog.entity)
      .filter(
        (entity): entity is Api.Channel =>
          entity instanceof Api.Channel && entity.broadcast === true,
      );
  };
  const channelPage = (channels: Api.Channel[], page: number) => {
    const pages = Math.max(1, Math.ceil(channels.length / 10));
    page = Math.min(page, pages - 1);
    const keyboard = new InlineKeyboard();
    for (const channel of channels.slice(page * 10, page * 10 + 10)) {
      const id = channel.id.toString();
      keyboard
        .text(
          `${settings.isChannelEnabled(id) ? "✅" : "⛔"} ${compact(channel.title, 45)}`,
          `channel:${id}:${page}`,
        )
        .row();
    }
    if (page > 0) keyboard.text("←", `channels:${page - 1}`);
    if (page + 1 < pages) keyboard.text("→", `channels:${page + 1}`);
    return {
      text: channels.length
        ? `Каналы (${page + 1}/${pages}). Нажмите, чтобы изменить настройку.\n✅ — включён, ⛔ — отключён.`
        : "Подписанные каналы не найдены.",
      keyboard,
    };
  };

  bot.command("channels", async (ctx) => {
    try {
      const page = channelPage(await loadChannels(), 0);
      await ctx.reply(page.text, { reply_markup: page.keyboard });
    } catch (error) {
      console.error(`[control] channels failed: ${errorMessage(error)}`);
      await ctx.reply("Не удалось загрузить каналы. Попробуйте позже.");
    }
  });

  bot.callbackQuery(
    /^(?:channels:(\d+)|channel:([1-9]\d{0,19}):(\d+))$/,
    async (ctx) => {
      const id = ctx.match[2];
      const pageNumber = Number(ctx.match[1] ?? ctx.match[3]);
      await ctx.answerCallbackQuery().catch(() => undefined);
      try {
        const channels = await loadChannels();
        if (id) {
          if (!channels.some((channel) => channel.id.toString() === id)) {
            await ctx.reply(
              "Канал больше не найден. Откройте /channels заново.",
            );
            return;
          }
          await settings.toggleChannel(id);
        }
        const page = channelPage(channels, pageNumber);
        await ctx.editMessageText(page.text, { reply_markup: page.keyboard });
      } catch (error) {
        console.error(
          `[control] channel update failed: ${errorMessage(error)}`,
        );
        await ctx.reply(
          "Не удалось обновить список каналов. Откройте /channels заново.",
        );
      }
    },
  );

  bot.command("status", async (ctx) => {
    const minutes = Math.floor(process.uptime() / 60);
    await ctx.reply(
      [
        `Статус: ${state()}`,
        `Автопубликация ${autoPostState()}`,
        `Аптайм: ${Math.floor(minutes / 60)}ч ${minutes % 60}м`,
        `Ожидают решения: ${store.size}`,
        `AI: работает ${ai.active} / в очереди ${ai.queued} / лимит ${config.maxAiConcurrency}`,
        `Модель: ${config.openrouterModel}`,
        `Стиль: ${styleSource()}`,
        "",
        "За сессию:",
        `Подходящих постов: ${stats.eligiblePosts}`,
        `Предложений: ${stats.proposals}`,
        `Пропущено моделью: ${stats.modelSkips}`,
        `Очередь заполнена: ${stats.queueFullSkips}`,
        `Отправлено: ${stats.commentsSent}`,
        `Автопубликаций: ${stats.autoPostsSent} / ошибок отправки: ${stats.autoPostFailures}`,
        `Пропущено вручную: ${stats.manualSkips}`,
        `Ошибок AI: ${stats.aiFailures}`,
        `Повторных генераций: ${stats.regenerations} / ошибок: ${stats.regenerationFailures}`,
      ].join("\n"),
    );
  });

  bot.command("settings", async (ctx) => {
    await ctx.reply(
      [
        `Статус: ${state()}`,
        `Автопубликация ${autoPostState()}`,
        `Модель: ${config.openrouterModel}`,
        `AI: параллельно ${config.maxAiConcurrency}, очередь ${config.maxAiQueue}`,
        `Ожидающие: до ${config.maxPending}, срок ${config.pendingTtlMs / 60_000} мин`,
        `Текст поста: от ${config.minPostChars}, в AI до ${config.maxPostChars} символов`,
        `Таймаут AI: ${config.aiTimeoutMs / 1000}с, повторов: ${config.aiRetries}`,
        `\nСтиль (${styleSource()}):\n${settings.getCommentStyle()}`,
      ].join("\n"),
    );
  });

  bot.command("autopost", async (ctx) => {
    const mode = ctx.match.trim().toLowerCase();
    if (mode !== "on" && mode !== "off") {
      await ctx.reply(
        `Автопубликация ${autoPostState()}.\n/autopost on — включить для новых постов\n/autopost off — вернуть ручное подтверждение`,
      );
      return;
    }
    try {
      await settings.setAutoPost(mode === "on");
    } catch (error) {
      console.error(
        `[settings] automatic posting update failed: ${errorMessage(error)}`,
      );
      await ctx.reply("Не удалось сохранить режим автопубликации.");
      return;
    }
    await ctx.reply(
      mode === "on"
        ? "Автопубликация включена для новых постов во включённых каналах."
        : "Автопубликация выключена. Новые варианты будут приходить на подтверждение.",
    );
  });

  bot.command("style", async (ctx) => {
    const style = ctx.match.trim();
    if (!style) {
      await ctx.reply(
        `Текущий стиль (${styleSource()}):\n\n${settings.getCommentStyle()}`,
      );
      return;
    }
    try {
      if (style.toLowerCase() === "reset") await settings.resetCommentStyle();
      else await settings.setCommentStyle(style);
    } catch (error) {
      console.error(`[settings] style update failed: ${errorMessage(error)}`);
      await ctx.reply(
        error instanceof StyleValidationError
          ? error.message
          : "Не удалось сохранить стиль. Настройки не изменены.",
      );
      return;
    }
    await ctx.reply(
      `Стиль сохранён (${styleSource()}). Применится к следующей генерации.`,
    );
  });

  bot.command(["pause", "resume"], async (ctx) => {
    const pause = ctx.hasCommand("pause");
    try {
      if (pause) await settings.pause();
      else await settings.resume();
    } catch (error) {
      console.error(`[settings] pause update failed: ${errorMessage(error)}`);
      await ctx.reply("Не удалось сохранить состояние. Настройки не изменены.");
      return;
    }
    await ctx.reply(
      pause
        ? "Пауза. Ожидающие предложения доступны."
        : "Обработка новых постов возобновлена.",
    );
  });

  bot.callbackQuery(/^(send|regen|skip):([^:]+)(?::([0-2]))?$/, async (ctx) => {
    const action = ctx.match[1];
    const id = ctx.match[2];
    const index = ctx.match[3];
    if (!id) return;
    // A failed acknowledgement must not leave an operation locked or discard work.
    const answer = (text: string): Promise<unknown> =>
      ctx.answerCallbackQuery({ text }).catch(() => undefined);
    if (busy.has(id)) {
      await answer("Уже обрабатывается");
      return;
    }
    const item = store.get(id);
    if (!item) {
      await answer("Предложение истекло или уже обработано");
      await ctx.editMessageReplyMarkup().catch(() => undefined);
      return;
    }
    if (
      action !== "skip" &&
      !settings.isChannelEnabled(item.channel.id.toString())
    ) {
      await answer("Канал отключён. Включите его через /channels.");
      return;
    }
    if (
      action === "send" &&
      (index === undefined || !item.comments[Number(index)])
    ) {
      await answer("Вариант не найден");
      return;
    }
    if (action === "regen" && ai.queued >= config.maxAiQueue) {
      await answer("Очередь AI заполнена. Попробуйте позже.");
      return;
    }

    busy.add(id);
    const edit = async (
      proposal: PendingProposal,
      note = "",
      controls = true,
    ): Promise<boolean> => {
      try {
        await ctx.editMessageText(proposalText(proposal, note), {
          parse_mode: "HTML",
          reply_markup: controls
            ? proposalKeyboard(proposal)
            : new InlineKeyboard(),
        });
        return true;
      } catch (error) {
        console.error(`[control] proposal edit failed: ${errorMessage(error)}`);
        return false;
      }
    };

    try {
      if (action === "skip") {
        store.delete(id);
        stats.manualSkips += 1;
        await answer("Пропущено");
        if (!(await edit(item, "Пропущено", false))) {
          await ctx.editMessageReplyMarkup().catch(() => undefined);
        }
        return;
      }

      if (action === "send") {
        const comment = item.comments[Number(index)]!;
        await answer("Отправляю…");
        store.take(id);
        try {
          await sendComment(client, item, comment);
        } catch (error) {
          store.set({ ...item, createdAt: Date.now() });
          console.error(`[control] send failed: ${errorMessage(error)}`);
          await edit(
            item,
            "Отправка не подтверждена. Проверьте пост перед повторной попыткой.",
          );
          return;
        }
        // Once Telegram accepts the comment, UI errors must never restore it.
        stats.commentsSent += 1;
        if (!(await edit(item, `Отправлено: ${comment}`, false))) {
          await ctx.editMessageReplyMarkup().catch(() => undefined);
        }
        return;
      }

      // Reserve a shared AI slot before awaiting callback acknowledgement.
      stats.regenerations += 1;
      const generation = ai.run(() =>
        generateComments(
          {
            channelTitle: item.channelTitle,
            postText: item.postText,
            previous: item.comments,
          },
          settings,
        ),
      );
      // Attach rejection handling immediately, including while answering the callback.
      const result = generation.then(
        (generated) => ({ generated }),
        (error: unknown) => ({ error }),
      );
      await answer("Генерирую…");
      const outcome = await result;
      if ("error" in outcome) {
        stats.regenerationFailures += 1;
        console.error(
          `[control] regeneration failed: ${errorMessage(outcome.error)}`,
        );
        store.set({ ...item, createdAt: Date.now() });
        await edit(
          item,
          "Не удалось обновить варианты. Можно выбрать прежние или повторить.",
        );
        return;
      }
      const generated = outcome.generated;
      if (generated.comments.length === 0) {
        store.delete(id);
        stats.modelSkips += 1;
        if (
          !(await edit(item, "Пропущено моделью: неподходящий пост", false))
        ) {
          await ctx.editMessageReplyMarkup().catch(() => undefined);
        }
        return;
      }
      const updated = {
        ...item,
        comments: generated.comments,
        createdAt: Date.now(),
      };
      // Commit new choices only if Telegram displayed them; otherwise retain old choices.
      if (await edit(updated)) store.set(updated);
      else store.set({ ...item, createdAt: Date.now() });
    } finally {
      busy.delete(id);
    }
  });

  bot.on("callback_query:data", async (ctx) => {
    await ctx
      .answerCallbackQuery({ text: "Кнопка больше неактуальна" })
      .catch(() => undefined);
  });

  bot.catch((error) => {
    console.error(`[control] ${errorMessage(error.error)}`);
  });
  return {
    bot,
    drain: async () => {
      await Promise.all(operations);
    },
  };
}

export async function sendProposal(
  bot: Bot,
  item: PendingProposal,
  note?: string,
): Promise<void> {
  await bot.api.sendMessage(config.ownerUserId, proposalText(item, note), {
    parse_mode: "HTML",
    reply_markup: proposalKeyboard(item),
  });
}
