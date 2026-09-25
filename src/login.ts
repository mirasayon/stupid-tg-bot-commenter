import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name} in .env`);
  return value;
}

const apiId = Number(required("TELEGRAM_API_ID"));
const apiHash = required("TELEGRAM_API_HASH");

if (!Number.isSafeInteger(apiId) || apiId <= 0) {
  throw new Error("TELEGRAM_API_ID must be a positive integer");
}

const rl = createInterface({ input, output });
const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
  connectionRetries: 5,
});

try {
  await client.start({
    phoneNumber: () => rl.question("Phone (+998...): "),
    phoneCode: () => rl.question("Telegram login code: "),
    password: () => rl.question("2FA password (if enabled): "),
    onError: (error) => console.error("Telegram auth error:", error),
  });

  const me = await client.getMe();
  console.log(`\nLogged in as ${"username" in me && me.username ? `@${me.username}` : "Telegram user"}.`);
  console.log(`OWNER_USER_ID=${me.id.toString()}`);
  console.log("\nPut this into TELEGRAM_SESSION in .env:\n");
  console.log(client.session.save());
  console.log("\nTreat this value like a password. Do not commit or send it to anyone.");
} finally {
  rl.close();
  await client.disconnect();
}
