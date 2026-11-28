import "./test-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SettingsStore } from "../settings.ts";

const { generateComments, parseGenerated } = await import("../generator.ts");
const comments = ["Первый вариант", "Второй вариант", "Третий вариант"];
const content = JSON.stringify({ skip: false, comments });
const response = (): Response =>
  Response.json({ choices: [{ message: { content } }] });

test("structured output rejects mixed, duplicate, extra, or non-JSON options", () => {
  for (const count of [1, 2, 3]) {
    const options = comments.slice(0, count);
    assert.deepEqual(
      parseGenerated(JSON.stringify({ skip: false, comments: options })),
      { comments: options },
    );
  }
  assert.deepEqual(parseGenerated(`\`\`\`json\n${content}\n\`\`\``), {
    comments,
  });
  assert.equal(
    parseGenerated('{"skip":true,"reason":"sensitive","comments":[]}')
      .skipReason,
    "sensitive",
  );
  for (const text of [
    "null",
    `prefix ${content}`,
    JSON.stringify({ skip: false, comments: [...comments, "Лишний"] }),
    JSON.stringify({ skip: false, comments: ["Первый вариант", 42] }),
    JSON.stringify({ skip: false, comments: ["same", "same", "other"] }),
    '{"skip":false,"comments":[]}',
    '{"skip":true,"comments":["unexpected"]}',
    '{"comments":[]}',
    "{invalid",
  ]) {
    assert.throws(() => parseGenerated(text));
  }
});

test("comment cleanup removes list markers and preserves leading numbers", () => {
  const parsed = parseGenerated(
    JSON.stringify({
      skip: false,
      comments: [
        "6% положительных — даже у рекламы больше",
        "1. 3D теперь и у учебника",
        "— -5°C дома. Где взять летний тариф?",
      ],
    }),
  );
  assert.deepEqual(parsed.comments, [
    "6% положительных — даже у рекламы больше",
    "3D теперь и у учебника",
    "-5°C дома. Где взять летний тариф?",
  ]);
});

test("comment cleanup preserves quotes within a reply", () => {
  const parsed = parseGenerated(
    JSON.stringify({
      skip: false,
      comments: [
        "Пятый уровень — кнопка «закрыть вкладку»",
        "«Одна фраза в кавычках»",
        "«Быстро» и «качественно»",
      ],
    }),
  );
  assert.deepEqual(parsed.comments, [
    "Пятый уровень — кнопка «закрыть вкладку»",
    "Одна фраза в кавычках",
    "«Быстро» и «качественно»",
  ]);
});

test("current style, bounded retries, free fallback, non-retryable errors", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "commenter-generator-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = await SettingsStore.load(
    "default",
    join(dir, "settings.json"),
  );
  const input = {
    channelTitle: "Test",
    postText: "Test post\nA second line",
    previous: ["Предыдущий вариант"],
  };
  const bodies: Array<{ model: string; messages: Array<{ content: string }> }> =
    [];
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return response();
    },
  );
  await generateComments(input, settings);
  await settings.setCommentStyle("runtime style");
  await generateComments(input, settings);
  assert.match(
    bodies[0]?.messages[0]?.content ?? "",
    /Стиль владельца: default/,
  );
  assert.match(
    bodies[1]?.messages[0]?.content ?? "",
    /Стиль владельца: runtime style/,
  );
  assert.deepEqual(JSON.parse(bodies[1]!.messages[1]!.content), input);
  assert.ok(!("provider" in bodies[0]!));

  for (const status of [400, 401, 403, 404, 422]) {
    fetchMock.mock.resetCalls();
    fetchMock.mock.mockImplementation(async () =>
      Response.json({ error: { message: "test-api-key" } }, { status }),
    );
    await assert.rejects(
      generateComments(input, settings),
      (error: Error) =>
        error.message.includes(String(status)) &&
        !error.message.includes("test-api-key"),
    );
    assert.equal(fetchMock.mock.callCount(), 1);
  }
  for (const status of [429, 500, 503]) {
    bodies.length = 0;
    fetchMock.mock.mockImplementation(
      async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        if (bodies.length === 1)
          return Response.json({}, { status, headers: { "Retry-After": "0" } });
        return response();
      },
    );
    assert.deepEqual(await generateComments(input, settings), { comments });
    assert.deepEqual(
      bodies.map((b) => b.model),
      ["test/model", "openrouter/free"],
    );
  }
  fetchMock.mock.resetCalls();
  fetchMock.mock.mockImplementation(async () =>
    Response.json({}, { status: 429, headers: { "Retry-After": "0" } }),
  );
  await assert.rejects(generateComments(input, settings));
  assert.equal(fetchMock.mock.callCount(), 2);

  fetchMock.mock.resetCalls();
  fetchMock.mock.mockImplementation(async () => {
    throw new DOMException("Timed out", "TimeoutError");
  });
  await assert.rejects(generateComments(input, settings));
  assert.equal(fetchMock.mock.callCount(), 2);

  fetchMock.mock.resetCalls();
  fetchMock.mock.mockImplementation(async () =>
    Response.json({ error: { code: 401 } }),
  );
  await assert.rejects(generateComments(input, settings));
  assert.equal(fetchMock.mock.callCount(), 1);
});
