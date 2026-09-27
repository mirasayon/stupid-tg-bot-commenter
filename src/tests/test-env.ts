// Deliberately fake values. Tests never load production env files or contact services.
Object.assign(process.env, {
  TELEGRAM_API_ID: "1",
  TELEGRAM_API_HASH: "test-hash",
  TELEGRAM_SESSION: "test-session",
  CONTROL_BOT_TOKEN: "123:test-token",
  OWNER_USER_ID: "123",
  OPENROUTER_API_KEY: "test-api-key",
  OPENROUTER_MODEL: "test/model",
  OPENROUTER_BASE_URL: "https://example.invalid",
  AI_RETRIES: "1",
  AI_TIMEOUT_MS: "1000",
  MAX_AI_CONCURRENCY: "1",
  MAX_AI_QUEUE: "1",
});
