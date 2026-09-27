export function errorMessage(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const [name, value] of Object.entries(process.env)) {
    const secret = value?.trim();
    if (
      secret &&
      /TOKEN|SECRET|PASSWORD|API_KEY|API_HASH|TELEGRAM_SESSION/i.test(name)
    ) {
      message = message.replaceAll(secret, "[redacted]");
    }
  }
  return message.replace(/[\r\n]+/g, " ").slice(0, 500);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function compactWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
