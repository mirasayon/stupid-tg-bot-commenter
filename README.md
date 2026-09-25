# tg-commenter

A Telegram user-account assistant that watches new posts in all subscribed broadcast channels, generates three short Russian comment options, and sends them to a private control bot. Nothing is published until the owner presses one of the approval buttons.

There is no channel whitelist.

## AI cost

The project uses OpenRouter instead of the OpenAI API. By default it uses `openrouter/free`, which routes requests to currently available free models. Token pricing for that router is $0, but normal OpenRouter rate limits and availability still apply.

## Requirements

- Node.js 24+
- Telegram `api_id` and `api_hash` from `my.telegram.org`
- A normal Telegram bot token from `@BotFather` for the approval UI
- Your Telegram numeric user ID (`OWNER_USER_ID`)
- A free OpenRouter API key from `https://openrouter.ai/settings/keys`

## Setup

```bash
cp .env.example .env
npm install
```

Fill in `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`, then create the user-account session:

```bash
npm run login
```

Copy the printed session string into `TELEGRAM_SESSION` in `.env`. Treat it like a password.

Create an OpenRouter API key, then fill the remaining values:

```env
CONTROL_BOT_TOKEN=...
OWNER_USER_ID=...
OPENROUTER_API_KEY=sk-or-v1-...
OPENROUTER_MODEL=openrouter/free
```

`OPENROUTER_BASE_URL` normally does not need to be changed.

Open the control bot in Telegram and press `/start` once. Telegram bots cannot initiate a private chat before the user starts them.

Run:

```bash
npm run dev
```

Production:

```bash
npm run typecheck
npm run build
npm start
```

## How it works

1. The MTProto client is logged in as the user's actual Telegram account.
2. It receives new posts from subscribed broadcast channels.
3. Posts without a comment thread or enough text are ignored.
4. OpenRouter generates three short options using `openrouter/free` by default.
5. The private control bot shows `1 / 2 / 3 / Ещё / Пропустить`.
6. Only an explicit `1 / 2 / 3` press publishes the selected comment from the user account into the post's linked discussion thread.

The code intentionally does not bulk-publish comments without owner approval.

## Changing the AI model

You can replace the free router with any OpenRouter model slug:

```env
OPENROUTER_MODEL=openrouter/free
```

Keeping `openrouter/free` avoids paid token usage.
