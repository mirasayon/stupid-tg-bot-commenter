import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions/index.js";
import { config } from "./config.ts";
import type { PendingProposal } from "./state.ts";

export function createUserClient(): TelegramClient {
  return new TelegramClient(
    new StringSession(config.telegramSession),
    config.telegramApiId,
    config.telegramApiHash,
    {
      connectionRetries: 10,
      floodSleepThreshold: 60,
    },
  );
}

export function sendComment(
  client: Pick<TelegramClient, "sendMessage">,
  { channel, postId }: Pick<PendingProposal, "channel" | "postId">,
  comment: string,
) {
  return client.sendMessage(channel, {
    message: comment,
    commentTo: postId,
    linkPreview: false,
  });
}
