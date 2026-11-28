import { randomUUID } from "node:crypto";
import { Api } from "teleproto";
import type { TelegramClient } from "teleproto";
import type { NewMessageEvent } from "teleproto/events/index.d.ts";
import { config } from "./config.ts";
import { generateComments } from "./generator.ts";
import type { SettingsStore } from "./settings.ts";
import { RecentKeySet } from "./state.ts";
import type { AsyncLimiter, PendingProposal, PendingStore } from "./state.ts";
import type { RuntimeStats } from "./stats.ts";
import { sendComment } from "./telegram.ts";
import { errorMessage } from "./utils.ts";

interface PostHandlerOptions {
  settings: SettingsStore;
  pending: PendingStore;
  stats: RuntimeStats;
  ai: AsyncLimiter;
  client: Pick<TelegramClient, "sendMessage">;
  isStopping: () => boolean;
  showProposal: (item: PendingProposal, note?: string) => Promise<void>;
}

export function createPostHandler({
  settings,
  pending,
  stats,
  ai,
  client,
  isStopping,
  showProposal,
}: PostHandlerOptions): (event: NewMessageEvent) => Promise<void> {
  const recent = new RecentKeySet(
    config.maxRecentPosts,
    config.recentPostTtlMs,
  );
  // Keep running work deduplicated even if the bounded recent cache evicts its key.
  const inFlight = new Set<string>();

  return async (event) => {
    let key: string | undefined;
    let completed = false;
    try {
      if (isStopping() || settings.isPaused()) return;
      const autoPostRevision = settings.getAutoPostRevision();
      const message = event.message;
      if (!event.isChannel || message.out) return;
      const postText = message.message?.trim() ?? "";
      if (
        postText.length < config.minPostChars ||
        message.replies?.comments !== true
      )
        return;
      const chat = await message.getChat();
      if (isStopping() || settings.isPaused()) return;
      if (!(chat instanceof Api.Channel) || !chat.broadcast) return;
      const channelId = chat.id.toString();
      if (!settings.isChannelEnabled(channelId)) return;

      const candidate = `${channelId}:${message.id}`;
      if (
        inFlight.has(candidate) ||
        pending.hasPost(channelId, message.id) ||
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
          isStopping() ||
          settings.isPaused() ||
          !settings.isChannelEnabled(channelId)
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
      if (!generated || !settings.isChannelEnabled(channelId)) return;
      const [firstComment] = generated.comments;
      if (firstComment === undefined) {
        stats.modelSkips += 1;
        completed = true;
        return;
      }
      const post = { channel: chat, postId: message.id };
      let note: string | undefined;
      if (
        autoPostRevision !== undefined &&
        autoPostRevision === settings.getAutoPostRevision() &&
        !settings.isPaused() &&
        !isStopping()
      ) {
        // A network failure can arrive after Telegram has accepted the comment.
        completed = true;
        try {
          await sendComment(client, post, firstComment);
          stats.commentsSent += 1;
          stats.autoPostsSent += 1;
          return;
        } catch (error) {
          stats.autoPostFailures += 1;
          console.error(
            `[channel] automatic send failed: ${errorMessage(error)}`,
          );
          if (!settings.isChannelEnabled(channelId)) return;
          note =
            "Автопубликация не подтверждена. Проверьте пост перед повторной отправкой.";
        }
      }

      const item: PendingProposal = {
        ...post,
        id: randomUUID(),
        postText,
        channelTitle: chat.title,
        comments: generated.comments,
        createdAt: Date.now(),
      };
      pending.set(item);
      try {
        await showProposal(item, note);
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
        if (completed) recent.hasOrAdd(key);
        else recent.delete(key);
        inFlight.delete(key);
      }
    }
  };
}
