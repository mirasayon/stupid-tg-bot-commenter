import { config } from "./config.js";

export interface GeneratedComments {
  comments: string[];
  skipReason?: string;
}

const instructions = `
You write short, genuinely funny Telegram comments in Russian for a real user's approval.

Rules:
- Return ONLY valid JSON matching: {"skip": boolean, "reason": string, "comments": string[]}.
- If skip=false, comments must contain exactly 3 distinct options.
- Each comment: one short sentence, preferably 4-18 words.
- Natural internet Russian; dry humor, absurdity or light sarcasm is fine.
- No hashtags, no quotation marks around the whole comment, no explanation of the joke.
- Do not pretend to have personal knowledge or firsthand experience.
- Do not insult private individuals, target protected groups, use slurs, threaten, sexually harass, or encourage wrongdoing.
- Do not make jokes about deaths, disasters, severe injuries, medical emergencies, abuse, or minors.
- For political/electoral/public-policy persuasion or campaigning, set skip=true.
- If the post is too contextless to make a decent joke, set skip=true.
`.trim();

function cleanJson(text: string): string {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

type OpenRouterResponse = {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  error?: {
    message?: string;
  };
};

export async function generateComments(
  postText: string,
  previous: string[] = [],
): Promise<GeneratedComments> {
  const input = [
    "Telegram post:",
    postText.slice(0, 5000),
    previous.length
      ? `\nDo not repeat these previous options:\n${previous.map((x) => `- ${x}`).join("\n")}`
      : "",
  ].join("\n");

  const response = await fetch(`${config.openrouterBaseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.openrouterApiKey}`,
      "Content-Type": "application/json",
      "X-Title": "tg-commenter",
    },
    body: JSON.stringify({
      model: config.openrouterModel,
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: input },
      ],
      response_format: { type: "json_object" },
      temperature: 0.9,
      max_tokens: 220,
    }),
  });

  const payload = (await response.json().catch(() => ({}))) as OpenRouterResponse;

  if (!response.ok) {
    const detail = payload.error?.message?.trim();
    throw new Error(
      `OpenRouter request failed (${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }

  const text = payload.choices?.[0]?.message?.content;
  if (!text) {
    throw new Error("OpenRouter returned no text response");
  }

  const raw = cleanJson(text);
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Model returned invalid JSON: ${raw.slice(0, 400)}`);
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
    return {
      comments: [],
      skipReason:
        typeof result.reason === "string" && result.reason.trim()
          ? result.reason.trim()
          : "model chose to skip",
    };
  }

  if (!Array.isArray(result.comments)) {
    throw new Error("Model payload has no comments array");
  }

  const comments = result.comments
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().replace(/^[-–—\d.)\s]+/, ""))
    .filter(Boolean)
    .slice(0, 3);

  if (comments.length !== 3) {
    throw new Error("Model did not return exactly 3 usable comments");
  }

  return { comments };
}
