import { randomUUID } from "node:crypto";
import { Api } from "teleproto";
import { NewMessage } from "teleproto/events/index.js";
import type { NewMessageEvent } from "teleproto/events/index.d.ts";
import { config } from "./config.ts";
import { createControlBot, sendProposal } from "./control-bot.ts";
import { generateComments } from "./generator.ts";
import { AsyncLimiter, PendingStore, RecentKeySet } from "./state.ts";
import { createUserClient } from "./telegram.ts";
import { errorMessage } from "./utils.ts";

function channelKey(channel: Api.Channel, postId: number): string {
  return `${channel.id.toString()}:${postId}`;
}

async function main(): Promise<void> {
  const pending = new PendingStore(config.maxPending, config.pendingTtlMs);
  const recent = new RecentKeySet(
    config.maxRecentPosts,
    config.recentPostTtlMs,
  );
  const ai = new AsyncLimiter(config.maxAiConcurrency);

  const userClient = createUserClient();
  await userClient.connect();
  const me = await userClient.getMe();

  const controlBot = createControlBot(userClient, pending);

  userClient.addEventHandler(
    async (event: NewMessageEvent) => {
      try {
        const message = event.message;
        if (!event.isChannel || message.out) return;

        const chat = await message.getChat();
        if (!(chat instanceof Api.Channel) || !chat.broadcast) return;

        const postText = message.message?.trim() ?? "";
        if (postText.length < config.minPostChars) return;

        const replies = message.replies;
        if (!replies || !("comments" in replies) || replies.comments !== true) {
          return;
        }

        const key = channelKey(chat, message.id);
        if (recent.hasOrAdd(key)) return;

        if (ai.queued >= config.maxAiQueue) {
          console.warn(`[skip] AI queue full: ${chat.title}`);
          return;
        }

        const generated = await ai.run(() =>
          generateComments({
            channelTitle: chat.title,
            postText,
          }),
        );

        if (generated.comments.length === 0) {
          console.log(
            `[skip] ${chat.title}: ${generated.skipReason ?? "model chose to skip"}`,
          );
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
        } catch (error) {
          pending.delete(item.id);
          throw error;
        }
      } catch (error) {
        console.error(`[channel] ${errorMessage(error)}`);
      }
    },
    new NewMessage({ incoming: true }),
  );

  const identity =
    "username" in me && me.username ? `@${me.username}` : me.id.toString();

  console.log(`User session connected as ${identity}`);
  console.log(
    `Listening to all subscribed broadcast channels; AI concurrency=${config.maxAiConcurrency}`,
  );

  let stopping = false;
  const stop = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal}: shutting down…`);
    controlBot.stop();
    await userClient.disconnect();
  };

  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));

  await controlBot.start({
    drop_pending_updates: true,
    onStart: (info) => console.log(`Control bot started: @${info.username}`),
  });
}

main().catch((error) => {
  console.error(`[fatal] ${errorMessage(error)}`);
  process.exitCode = 1;
});
