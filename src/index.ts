import { randomUUID } from "node:crypto";
import { Api } from "teleproto";
import { NewMessage } from "teleproto/events/index.js";
import type { NewMessageEvent } from "teleproto/events/index.d.ts";
import { config } from "./config.ts";
import {
  createControlBot,
  registerCommands,
  sendProposal,
} from "./control-bot.ts";
import { generateComments } from "./generator.ts";
import { SettingsStore } from "./settings.ts";
import { AsyncLimiter, PendingStore, RecentKeySet } from "./state.ts";
import { RuntimeStats } from "./stats.ts";
import { createUserClient } from "./telegram.ts";
import { errorMessage } from "./utils.ts";

async function main(): Promise<void> {
  const settings = await SettingsStore.load(config.commentStyle);
  console.log(
    `Runtime settings loaded; style=${settings.isCustomStyle() ? "custom" : "default"}; paused=${settings.isPaused()}`,
  );
  const stats = new RuntimeStats();
  const pending = new PendingStore(config.maxPending, config.pendingTtlMs);
  const recent = new RecentKeySet(
    config.maxRecentPosts,
    config.recentPostTtlMs,
  );
  const ai = new AsyncLimiter(config.maxAiConcurrency);
  // Keep running work deduplicated even if the bounded recent cache evicts its key.
  const inFlight = new Set<string>();
  const handlers = new Set<Promise<void>>();
  let stopping = false;
  const userClient = createUserClient();
  const control = createControlBot(userClient, pending, settings, ai, stats);
  const controlBot = control.bot;
  let polling: Promise<void> | undefined;

  const processPost = async (event: NewMessageEvent): Promise<void> => {
    let key: string | undefined;
    let completed = false;
    try {
      if (stopping || settings.isPaused()) return;
      const message = event.message;
      if (!event.isChannel || message.out) return;
      const postText = message.message?.trim() ?? "";
      if (
        postText.length < config.minPostChars ||
        message.replies?.comments !== true
      )
        return;
      const chat = await message.getChat();
      if (stopping || settings.isPaused()) return;
      if (!(chat instanceof Api.Channel) || !chat.broadcast) return;
      if (!settings.isChannelEnabled(chat.id.toString())) return;

      const candidate = `${chat.id.toString()}:${message.id}`;
      if (
        inFlight.has(candidate) ||
        pending.hasPost(chat.id.toString(), message.id) ||
        recent.hasOrAdd(candidate)
      )
        return;
      key = candidate;
      stats.eligiblePosts += 1;
      if (ai.queued >= config.maxAiQueue) {
        stats.queueFullSkips += 1;
        return;
      }
      inFlight.add(key);
      const generated = await ai.run(async () => {
        if (
          stopping ||
          settings.isPaused() ||
          !settings.isChannelEnabled(chat.id.toString())
        )
          return undefined;
        try {
          return await generateComments(
            { channelTitle: chat.title, postText },
            settings,
          );
        } catch (error) {
          stats.aiFailures += 1;
          throw error;
        }
      });
      if (!generated || !settings.isChannelEnabled(chat.id.toString())) return;
      if (generated.comments.length === 0) {
        stats.modelSkips += 1;
        completed = true;
        return;
      }
      const item = {
        id: randomUUID(),
        channel: chat,
        postId: message.id,
        postText,
        channelTitle: chat.title,
        comments: generated.comments,
        createdAt: Date.now(),
      };
      pending.set(item);
      try {
        await sendProposal(controlBot, item);
        stats.proposals += 1;
        completed = true;
      } catch (error) {
        pending.delete(item.id);
        throw error;
      }
    } catch (error) {
      console.error(`[channel] ${errorMessage(error)}`);
    } finally {
      if (key) {
        inFlight.delete(key);
        // A redelivered update may retry failed work; do not cache transient failures.
        if (!completed) recent.delete(key);
      }
    }
  };

  const eventHandler = (event: NewMessageEvent): Promise<void> => {
    const job = processPost(event);
    handlers.add(job);
    void job.then(() => handlers.delete(job));
    return job;
  };
  const eventBuilder = new NewMessage({ incoming: true });
  let shutdown: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (shutdown) return shutdown;
    stopping = true;
    shutdown = (async () => {
      userClient.removeEventHandler(eventHandler, eventBuilder);
      try {
        if (controlBot.isRunning()) await controlBot.stop();
        await polling?.catch(() => undefined);
        await control.drain();
        await Promise.all(handlers);
      } finally {
        await userClient.disconnect();
      }
    })();
    return shutdown;
  };
  const onSignal = (): void => {
    console.log("Shutting down…");
    void stop().catch((error) => {
      console.error(`[shutdown] ${errorMessage(error)}`);
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await userClient.connect();
    if (stopping) {
      await userClient.disconnect();
      return;
    }
    const me = await userClient.getMe();
    const identity =
      "username" in me && me.username ? `@${me.username}` : me.id.toString();
    console.log(`User session connected as ${identity}`);
    if (stopping) return;
    // A new owner must first open the bot before chat-scoped menu registration works.
    await registerCommands(controlBot).catch((error) => {
      console.warn(
        `[control] command menu registration failed: ${errorMessage(error)}`,
      );
    });
    if (stopping) return;
    userClient.addEventHandler(eventHandler, eventBuilder);
    console.log(
      `Listener ${settings.isPaused() ? "paused" : "active"}; all subscribed broadcast channels; AI concurrency=${config.maxAiConcurrency}; model=${config.openrouterModel}`,
    );
    polling = controlBot.start({
      drop_pending_updates: true,
      onStart: (info) => console.log(`Control bot started: @${info.username}`),
    });
    await polling;
  } finally {
    await stop();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

main().catch((error) => {
  console.error(`[fatal] ${errorMessage(error)}`);
  process.exitCode = 1;
});
