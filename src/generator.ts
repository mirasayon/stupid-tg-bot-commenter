import { config } from "./config.ts";
import { compactWhitespace, errorMessage, sleep } from "./utils.ts";

export interface GeneratedComments {
  comments: string[];
  skipReason?: string;
}

interface GenerateInput {
  channelTitle: string;
  postText: string;
  previous?: string[];
}

const instructions = `
You write short, genuinely funny Telegram comments in Russian for a real user's approval.

Return only one valid JSON object. Use one of these shapes:
{"skip":false,"reason":"","comments":["comment 1","comment 2","comment 3"]}
{"skip":true,"reason":"short reason","comments":[]}

Rules:
- Produce three distinct comment options unless the post should be skipped.
- Each option should normally be one short sentence, around 4-18 words.
- Use natural modern Russian: dry humor, absurdity, understatement or light sarcasm.
- No hashtags, engagement bait, generic praise, joke explanations, or quotation marks around the whole comment.
- Never invent personal experience, private knowledge, facts, accusations or allegations.
- Do not insult private individuals, target protected groups, use slurs, threaten, sexually harass, or encourage wrongdoing.
- Skip deaths, disasters, severe injuries, medical emergencies, abuse, minors, or other situations where a joke would be inappropriate.
- Skip political/electoral/public-policy persuasion or campaigning.
- Skip if the post is too contextless to produce a specific non-generic joke.
`.trim();

type OpenRouterResponse = {
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null;
    };
  }>;
  error?: {
    message?: string;
    metadata?: {
      provider_name?: string;
      raw?: string;
    };
  };
};

class OpenRouterError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.name = "OpenRouterError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1_000, 60_000);
  }

  const at = Date.parse(value);
  if (Number.isNaN(at)) return undefined;

  return Math.min(Math.max(at - Date.now(), 0), 60_000);
}

function modelForAttempt(attempt: number): string {
  if (attempt === 0 || config.openrouterModel === "openrouter/free") {
    return config.openrouterModel;
  }

  return "openrouter/free";
}

function modelText(payload: OpenRouterResponse): string | undefined {
  const content = payload.choices?.[0]?.message?.content;

  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed || undefined;
  }

  if (!Array.isArray(content)) return undefined;

  const text = content
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("")
    .trim();

  return text || undefined;
}

function cleanJson(text: string): string {
  const withoutFence = text
    .trim()
    .replace(/^\`\`\`(?:json)?\s*/i, "")
    .replace(/\s*\`\`\`$/i, "")
    .trim();

  const start = withoutFence.indexOf("{");
  const end = withoutFence.lastIndexOf("}");

  return start >= 0 && end > start
    ? withoutFence.slice(start, end + 1)
    : withoutFence;
}

function normalizeComment(value: string): string {
  return compactWhitespace(value)
    .replace(/^[-–—•\d.)\s]+/, "")
    .replace(/^["“”«»']+|["“”«»']+$/g, "")
    .trim();
}

function parseGenerated(text: string): GeneratedComments {
  const raw = cleanJson(text);
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Model returned invalid JSON: ${raw.slice(0, 300)}`);
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Model returned an invalid payload");
  }

  const result = parsed as {
    skip?: unknown;
    reason?: unknown;
    comments?: unknown;
  };

  if (result.skip === true) {
    const reason =
      typeof result.reason === "string" && result.reason.trim()
        ? result.reason.trim()
        : "model chose to skip";

    return { comments: [], skipReason: reason };
  }

  if (result.skip !== false || !Array.isArray(result.comments)) {
    throw new Error("Model payload has an invalid skip/comments shape");
  }

  const comments = result.comments
    .filter((item): item is string => typeof item === "string")
    .map(normalizeComment)
    .filter((item) => item.length >= 2 && item.length <= 240)
    .filter((item, index, all) => all.indexOf(item) === index);

  if (comments.length !== 3) {
    throw new Error("Model did not return exactly 3 distinct usable comments");
  }

  return { comments };
}

function shouldRetry(error: unknown): boolean {
  if (error instanceof OpenRouterError) {
    return (
      error.status === 408 ||
      error.status === 409 ||
      error.status === 429 ||
      error.status >= 500
    );
  }

  return true;
}

async function requestModel(
  input: string,
  maxCompletionTokens: number,
  model: string,
): Promise<string> {
  const response = await fetch(`${config.openrouterBaseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.openrouterApiKey}`,
      "Content-Type": "application/json",
      "X-Title": "stupid-tg-bot-commenter",
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content: `${instructions}\n\nPreferred style: ${config.commentStyle}`,
        },
        { role: "user", content: input },
      ],
      provider: {
        allow_fallbacks: true,
      },
      max_tokens: maxCompletionTokens,
    }),
    signal: AbortSignal.timeout(config.aiTimeoutMs),
  });

  const payload = (await response
    .json()
    .catch(() => ({}))) as OpenRouterResponse;

  if (!response.ok) {
    const detail = payload.error?.message?.trim();
    const provider = payload.error?.metadata?.provider_name?.trim();
    const raw = payload.error?.metadata?.raw?.trim();
    const extra = [
      detail,
      provider ? `provider=${provider}` : "",
      raw && raw !== detail ? raw.slice(0, 300) : "",
    ]
      .filter(Boolean)
      .join("; ");

    throw new OpenRouterError(
      `OpenRouter request failed (${response.status})${extra ? `: ${extra}` : ""}`,
      response.status,
      parseRetryAfter(response.headers.get("retry-after")),
    );
  }

  const text = modelText(payload);
  if (!text) {
    const responseModel = payload.model ?? model;
    const finishReason = payload.choices?.[0]?.finish_reason ?? "unknown";
    throw new Error(
      `OpenRouter returned no text response (model=${responseModel}, finish_reason=${finishReason})`,
    );
  }

  return text;
}

export async function generateComments({
  channelTitle,
  postText,
  previous = [],
}: GenerateInput): Promise<GeneratedComments> {
  const input = [
    `Channel: ${channelTitle}`,
    "Telegram post:",
    postText.slice(0, config.maxPostChars),
    previous.length
      ? `\nDo not repeat these previous options:\n${previous
          .map((item) => `- ${item}`)
          .join("\n")}`
      : "",
  ].join("\n");

  let lastError: unknown;

  for (let attempt = 0; attempt <= config.aiRetries; attempt += 1) {
    try {
      const maxCompletionTokens = Math.min(1024 * 2 ** attempt, 4096);
      const model = modelForAttempt(attempt);
      return parseGenerated(
        await requestModel(input, maxCompletionTokens, model),
      );
    } catch (error) {
      lastError = error;

      if (attempt >= config.aiRetries || !shouldRetry(error)) {
        break;
      }

      const retryAfterMs =
        error instanceof OpenRouterError ? error.retryAfterMs : undefined;
      await sleep(retryAfterMs ?? Math.min(1_000 * 2 ** attempt, 8_000));
    }
  }

  throw new Error(`AI generation failed: ${errorMessage(lastError)}`);
}
