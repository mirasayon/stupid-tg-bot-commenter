import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { config } from "./config.js";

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
