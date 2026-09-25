import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";
import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions/index.js";
import { errorMessage } from "./utils.ts";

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
  connectionRetries: 10,
});

try {
  await client.start({
    phoneNumber: async () => (await rl.question("Phone (+998...): ")).trim(),
    phoneCode: async () => (await rl.question("Telegram login code: ")).trim(),
    password: async () => rl.question("2FA password: "),
    onError: (error) =>
      console.error(`Telegram auth error: ${errorMessage(error)}`),
  });

  const me = await client.getMe();
  const identity =
    "username" in me && me.username ? `@${me.username}` : "Telegram user";

  console.log(`\nLogged in as ${identity}.`);
  console.log(`OWNER_USER_ID=${me.id.toString()}`);
  console.log("\nTELEGRAM_SESSION=");
  console.log(client.session.save());
  console.log(
    "\nTreat TELEGRAM_SESSION like a password. Never commit or share it.",
  );
} finally {
  rl.close();
  await client.disconnect();
}
