function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

function positiveInt(name: string, fallback?: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing environment variable: ${name}`);
  }

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export const config = {
  telegramApiId: positiveInt("TELEGRAM_API_ID"),
  telegramApiHash: required("TELEGRAM_API_HASH"),
  telegramSession: required("TELEGRAM_SESSION"),
  controlBotToken: required("CONTROL_BOT_TOKEN"),
  ownerUserId: positiveInt("OWNER_USER_ID"),
  openrouterApiKey: required("OPENROUTER_API_KEY"),
  openrouterModel: process.env.OPENROUTER_MODEL?.trim() || "openrouter/free",
  openrouterBaseUrl:
    process.env.OPENROUTER_BASE_URL?.trim() || "https://openrouter.ai/api/v1",
  minPostChars: positiveInt("MIN_POST_CHARS", 20),
  maxPending: positiveInt("MAX_PENDING", 40),
} as const;
