import { NewMessage } from "teleproto/events/index.js";
import type { NewMessageEvent } from "teleproto/events/index.d.ts";
import { config } from "./config.ts";
import {
  createControlBot,
  registerCommands,
  sendProposal,
} from "./control-bot.ts";
import { createPostHandler } from "./post-handler.ts";
import { SettingsStore } from "./settings.ts";
import { AsyncLimiter, PendingStore } from "./state.ts";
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
  const ai = new AsyncLimiter(config.maxAiConcurrency);
  const handlers = new Set<Promise<void>>();
  let stopping = false;
  const userClient = createUserClient();
  const control = createControlBot(userClient, pending, settings, ai, stats);
  const controlBot = control.bot;
  let polling: Promise<void> | undefined;

  const processPost = createPostHandler({
    settings,
    pending,
    ai,
    stats,
    client: userClient,
    isStopping: () => stopping,
    showProposal: (item, note) => sendProposal(controlBot, item, note),
  });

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
