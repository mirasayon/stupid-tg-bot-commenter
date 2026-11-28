import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_STYLE_LENGTH = 1500;
const settingsPath = fileURLToPath(
  new URL("../.data/settings.json", import.meta.url),
);

interface Settings {
  commentStyle?: string;
  paused: boolean;
  autoPost?: boolean;
  disabledChannels?: string[];
}

export class StyleValidationError extends Error {}

function validateStyle(style: string): string {
  const trimmed = style.trim();
  if (!trimmed || trimmed.length > MAX_STYLE_LENGTH) {
    throw new StyleValidationError(
      `Стиль должен содержать от 1 до ${MAX_STYLE_LENGTH} символов.`,
    );
  }
  return trimmed;
}

export class SettingsStore {
  #settings: Settings = { paused: false };
  #autoPostRevision = 0;
  #writes: Promise<void> = Promise.resolve();
  readonly #path: string;
  readonly #defaultStyle: string;

  private constructor(defaultStyle: string, path: string) {
    this.#defaultStyle = defaultStyle.trim();
    this.#path = path;
  }

  static async load(
    defaultStyle: string,
    path = settingsPath,
    warn: (message: string) => void = console.warn,
  ): Promise<SettingsStore> {
    const store = new SettingsStore(defaultStyle, path);
    try {
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Invalid settings");
      }
      const raw = value as Record<string, unknown>;
      if (raw.paused !== undefined && typeof raw.paused !== "boolean") {
        throw new Error("Invalid paused state");
      }
      if (raw.autoPost !== undefined && typeof raw.autoPost !== "boolean") {
        throw new Error("Invalid automatic posting state");
      }
      if (
        raw.commentStyle !== undefined &&
        typeof raw.commentStyle !== "string"
      ) {
        throw new Error("Invalid style");
      }
      if (
        raw.disabledChannels !== undefined &&
        (!Array.isArray(raw.disabledChannels) ||
          !raw.disabledChannels.every(
            (id: unknown) =>
              typeof id === "string" && /^[1-9]\d{0,19}$/.test(id),
          ))
      ) {
        throw new Error("Invalid disabled channels");
      }
      // Explicit allowlist: never retain or serialize arbitrary configuration fields.
      store.#settings = {
        paused: raw.paused === true,
        ...(typeof raw.autoPost === "boolean"
          ? { autoPost: raw.autoPost }
          : {}),
        ...(Array.isArray(raw.disabledChannels)
          ? { disabledChannels: [...new Set(raw.disabledChannels as string[])] }
          : {}),
        ...(typeof raw.commentStyle === "string"
          ? { commentStyle: validateStyle(raw.commentStyle) }
          : {}),
      };
    } catch (error) {
      if (!(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      )) {
        warn("[settings] Could not load settings; using defaults.");
      }
    }
    return store;
  }

  getCommentStyle(): string {
    return this.#settings.commentStyle ?? this.#defaultStyle;
  }

  isCustomStyle(): boolean {
    return this.#settings.commentStyle !== undefined;
  }

  isPaused(): boolean {
    return this.#settings.paused;
  }

  isAutoPostEnabled(): boolean {
    return this.#settings.autoPost === true;
  }

  getAutoPostRevision(): number | undefined {
    return this.isAutoPostEnabled() ? this.#autoPostRevision : undefined;
  }

  setAutoPost(autoPost: boolean): Promise<void> {
    return this.update((current) => ({ ...current, autoPost }));
  }

  isChannelEnabled(id: string): boolean {
    return !this.#settings.disabledChannels?.includes(id);
  }

  toggleChannel(id: string): Promise<void> {
    if (!/^[1-9]\d{0,19}$/.test(id)) throw new Error("Invalid channel ID");
    return this.update((current) => {
      const disabled = new Set(current.disabledChannels ?? []);
      if (disabled.has(id)) disabled.delete(id);
      else disabled.add(id);
      return { ...current, disabledChannels: [...disabled] };
    });
  }

  async setCommentStyle(style: string): Promise<void> {
    const commentStyle = validateStyle(style);
    await this.update((current) => ({ ...current, commentStyle }));
  }

  resetCommentStyle(): Promise<void> {
    return this.update(({ commentStyle: _style, ...current }) => current);
  }

  pause(): Promise<void> {
    return this.update((current) => ({ ...current, paused: true }));
  }

  resume(): Promise<void> {
    return this.update((current) => ({ ...current, paused: false }));
  }

  private update(change: (current: Settings) => Settings): Promise<void> {
    const write = this.#writes.then(async () => {
      const next = change(this.#settings);
      const temporary = `${this.#path}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(this.#path), { recursive: true });
        await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temporary, this.#path);
        // Work accepted before a pause or mode change stays in manual approval.
        if (
          next.autoPost !== this.#settings.autoPost ||
          (next.paused && !this.#settings.paused)
        ) {
          this.#autoPostRevision += 1;
        }
        this.#settings = next;
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    });
    this.#writes = write.catch(() => undefined);
    return write;
  }
}
