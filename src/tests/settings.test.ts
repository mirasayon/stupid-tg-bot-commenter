import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MAX_STYLE_LENGTH, SettingsStore } from "../settings.ts";

test("settings persist only allowed fields; concurrent writes preserve changes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "commenter-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, ".data", "settings.json");
  const warnings: string[] = [];
  const settings = await SettingsStore.load(" default ", path, (s) =>
    warnings.push(s),
  );
  assert.equal(settings.getCommentStyle(), "default");
  assert.equal(settings.isPaused(), false);
  assert.equal(settings.isCustomStyle(), false);
  assert.deepEqual(warnings, []);

  await Promise.all([settings.setCommentStyle(" custom "), settings.pause()]);
  const loaded = await SettingsStore.load("default", path);
  assert.equal(loaded.getCommentStyle(), "custom");
  assert.equal(loaded.isCustomStyle(), true);
  assert.equal(loaded.isPaused(), true);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    commentStyle: "custom",
    paused: true,
  });

  await Promise.all([settings.resetCommentStyle(), settings.resume()]);
  const reset = await SettingsStore.load("new default", path);
  assert.equal(reset.getCommentStyle(), "new default");
  assert.equal(reset.isCustomStyle(), false);
  assert.equal(reset.isPaused(), false);
  assert.deepEqual(await readdir(join(dir, ".data")), ["settings.json"]);
});

test("invalid settings safely fall back without echoing file contents", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "commenter-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  for (const contents of [
    "{secret",
    "null",
    "[]",
    '{"paused":"yes"}',
    '{"autoPost":"on"}',
    '{"commentStyle":42}',
    '{"commentStyle":"  "}',
    JSON.stringify({ commentStyle: "x".repeat(1501) }),
  ]) {
    await writeFile(path, contents);
    const warnings: string[] = [];
    const settings = await SettingsStore.load("default", path, (s) =>
      warnings.push(s),
    );
    assert.equal(settings.getCommentStyle(), "default");
    assert.equal(settings.isPaused(), false);
    assert.equal(settings.isAutoPostEnabled(), false);
    assert.equal(warnings.length, 1);
    assert.ok(!warnings[0]?.includes("secret"));
  }
  await writeFile(
    path,
    JSON.stringify({ paused: true, CONTROL_BOT_TOKEN: "never-persist-this" }),
  );
  const settings = await SettingsStore.load("default", path);
  await settings.resume();
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { paused: false });
});

test("invalid styles and failed writes do not change memory; later writes recover", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "commenter-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  const settings = await SettingsStore.load("default", path);
  for (const style of ["", " \n ", "x".repeat(MAX_STYLE_LENGTH + 1)]) {
    await assert.rejects(settings.setCommentStyle(style));
  }
  await mkdir(path);
  await assert.rejects(settings.setCommentStyle("custom"));
  assert.equal(settings.getCommentStyle(), "default");
  assert.deepEqual(await readdir(dir), ["settings.json"]);
  await rm(path, { recursive: true });
  await settings.setCommentStyle("x".repeat(MAX_STYLE_LENGTH));
  assert.equal(settings.getCommentStyle().length, MAX_STYLE_LENGTH);
});

test("channel choices persist across concurrent changes and style reset", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "commenter-channels-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  const settings = await SettingsStore.load("default", path);
  assert.equal(settings.isChannelEnabled("123"), true);
  await Promise.all([
    settings.toggleChannel("123"),
    settings.toggleChannel("456"),
    settings.setCommentStyle("custom"),
  ]);
  await settings.resetCommentStyle();
  const loaded = await SettingsStore.load("default", path);
  assert.equal(loaded.isChannelEnabled("123"), false);
  assert.equal(loaded.isChannelEnabled("456"), false);
  assert.equal(loaded.isChannelEnabled("789"), true);
  await loaded.toggleChannel("123");
  assert.equal(
    (await SettingsStore.load("default", path)).isChannelEnabled("123"),
    true,
  );
  assert.throws(() => loaded.toggleChannel("bad"));
});

test("automatic posting is opt-in and persists across restarts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "commenter-autopost-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  await writeFile(path, '{"paused":true}');
  const settings = await SettingsStore.load("default", path);
  assert.equal(settings.isAutoPostEnabled(), false);

  await Promise.all([
    settings.setAutoPost(true),
    settings.toggleChannel("123"),
  ]);
  const enabled = await SettingsStore.load("default", path);
  assert.equal(enabled.isAutoPostEnabled(), true);
  assert.equal(enabled.isPaused(), true);
  assert.equal(enabled.isChannelEnabled("123"), false);

  await enabled.setAutoPost(false);
  assert.equal(
    (await SettingsStore.load("default", path)).isAutoPostEnabled(),
    false,
  );
});
