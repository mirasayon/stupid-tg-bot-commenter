function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

function integer(
  name: string,
  fallback: number | undefined,
  min: number,
  max: number,
): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing environment variable: ${name}`);
  }

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function normalizedUrl(name: string, fallback: string): string {
  const raw = process.env[name]?.trim() || fallback;
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${name} must use http:// or https://`);
  }
  return url.toString().replace(/\/$/, "");
}

export const config = Object.freeze({
  telegramApiId: integer(
    "TELEGRAM_API_ID",
    undefined,
    1,
    Number.MAX_SAFE_INTEGER,
  ),
  telegramApiHash: required("TELEGRAM_API_HASH"),
  telegramSession: required("TELEGRAM_SESSION"),
  controlBotToken: required("CONTROL_BOT_TOKEN"),
  ownerUserId: integer("OWNER_USER_ID", undefined, 1, Number.MAX_SAFE_INTEGER),

  openrouterApiKey: required("OPENROUTER_API_KEY"),
  openrouterModel: process.env.OPENROUTER_MODEL?.trim() || "openrouter/free",
  openrouterBaseUrl: normalizedUrl(
    "OPENROUTER_BASE_URL",
    "https://openrouter.ai/api/v1",
  ),
  commentStyle:
    process.env.COMMENT_STYLE?.trim() ||
    "Сухой интернет-юмор, лёгкий абсурд и сарказм без кринжа и натужных панчлайнов.",

  minPostChars: integer("MIN_POST_CHARS", 20, 1, 10_000),
  maxPostChars: integer("MAX_POST_CHARS", 5_000, 200, 50_000),
  maxPending: integer("MAX_PENDING", 40, 1, 500),
  pendingTtlMs: integer("PENDING_TTL_MINUTES", 120, 1, 24 * 60) * 60_000,
  recentPostTtlMs:
    integer("RECENT_POST_TTL_MINUTES", 360, 1, 7 * 24 * 60) * 60_000,
  maxRecentPosts: integer("MAX_RECENT_POSTS", 10_000, 100, 100_000),

  aiTimeoutMs: integer("AI_TIMEOUT_MS", 20_000, 1_000, 120_000),
  aiRetries: integer("AI_RETRIES", 2, 0, 5),
  maxAiConcurrency: integer("MAX_AI_CONCURRENCY", 2, 1, 8),
  maxAiQueue: integer("MAX_AI_QUEUE", 20, 1, 500),
});
