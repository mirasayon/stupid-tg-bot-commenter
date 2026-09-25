# stupid-tg-bot-commenter

Userbot-помощник для Telegram: слушает новые посты во всех broadcast-каналах, на которые подписан аккаунт, генерирует три коротких комментария через бесплатный OpenRouter router и присылает их владельцу в отдельного Telegram-бота. Публикация происходит только после нажатия `1 / 2 / 3`.

Whitelist каналов нет.

## Стек

Node.js 24, TypeScript, pnpm, teleproto (MTProto), grammY (Bot API) и OpenRouter `openrouter/free`.

## Настройка

```powershell
corepack enable
pnpm install
Copy-Item .env.example .env
```

Заполни в `.env` `TELEGRAM_API_ID` и `TELEGRAM_API_HASH` из `my.telegram.org`, затем один раз создай сессию пользовательского аккаунта:

```powershell
pnpm run tg:login
```

Команда выведет `OWNER_USER_ID` и `TELEGRAM_SESSION`. Вставь их в `.env`. `TELEGRAM_SESSION` даёт доступ к аккаунту, поэтому его нельзя коммитить или отправлять кому-либо.

Создай обычного бота через `@BotFather`, вставь `CONTROL_BOT_TOKEN`, затем создай OpenRouter API key и вставь `OPENROUTER_API_KEY`.

По умолчанию используется:

```env
OPENROUTER_MODEL=openrouter/free
```

Этот router выбирает доступную бесплатную модель. Платный OpenAI API проекту не нужен. Стиль можно менять через `COMMENT_STYLE`, не трогая код.

После этого открой control-бота в Telegram, нажми `/start` и запусти:

```powershell
pnpm dev
```

Проверка типов и production-запуск:

```powershell
pnpm run typecheck
pnpm run start
```

`pnpm run start` запускает исходники напрямую через Node.js 24 с `.env.production`.

## Что улучшено

- строгий TypeScript под Node.js 24;
- нативная загрузка `.env` через Node, без `dotenv`;
- bounded pending-store с TTL вместо бесконечного состояния в памяти;
- bounded recent-post cache, чтобы процесс не накапливал `seen` навсегда;
- ограничение параллельных AI-запросов и очереди для free-tier OpenRouter;
- timeout + retry/backoff для OpenRouter;
- fallback через бесплатный OpenRouter router при ошибках конкретной модели;
- защита от двойного нажатия кнопок публикации;
- нормальный graceful shutdown;
- GitHub Actions: install и typecheck.

## Основные переменные

`MIN_POST_CHARS` — слишком короткие посты игнорируются. `MAX_POST_CHARS` ограничивает текст, отправляемый модели. `MAX_PENDING` и `PENDING_TTL_MINUTES` управляют очередью вариантов. `AI_TIMEOUT_MS`, `AI_RETRIES`, `MAX_AI_CONCURRENCY` и `MAX_AI_QUEUE` защищают бесплатный AI endpoint от всплесков.

## Как это работает

1. teleproto подключается как обычный Telegram-аккаунт.
2. Новый пост приходит из любого подписанного broadcast-канала.
3. Посты без текста или открытых комментариев пропускаются.
4. OpenRouter генерирует три варианта.
5. Control-бот показывает `1 / 2 / 3 / Ещё / Пропустить`.
6. Только после выбора варианта teleproto публикует его от пользовательского аккаунта в discussion thread поста.

Автоматической массовой публикации без подтверждения владельца здесь нет.
