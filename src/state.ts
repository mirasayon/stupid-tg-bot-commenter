import type { Api } from "teleproto";

export interface PendingProposal {
  id: string;
  channel: Api.Channel;
  postId: number;
  postText: string;
  channelTitle: string;
  comments: string[];
  createdAt: number;
}

export class PendingStore {
  readonly #items = new Map<string, PendingProposal>();
  readonly #maxSize: number;
  readonly #ttlMs: number;

  constructor(maxSize: number, ttlMs: number) {
    this.#maxSize = maxSize;
    this.#ttlMs = ttlMs;
  }

  get size(): number {
    this.cleanupExpired();
    return this.#items.size;
  }

  get(id: string): PendingProposal | undefined {
    this.cleanupExpired();
    return this.#items.get(id);
  }

  hasPost(channelId: string, postId: number): boolean {
    this.cleanupExpired();
    for (const item of this.#items.values()) {
      if (item.channel.id.toString() === channelId && item.postId === postId)
        return true;
    }
    return false;
  }

  set(item: PendingProposal): void {
    this.cleanupExpired();
    this.#items.delete(item.id);

    while (this.#items.size >= this.#maxSize) {
      const oldestId = this.#items.keys().next().value as string | undefined;
      if (!oldestId) break;
      this.#items.delete(oldestId);
    }

    this.#items.set(item.id, item);
  }

  take(id: string): PendingProposal | undefined {
    const item = this.get(id);
    if (item) this.#items.delete(id);
    return item;
  }

  delete(id: string): boolean {
    return this.#items.delete(id);
  }

  cleanupExpired(now = Date.now()): void {
    for (const [id, item] of this.#items) {
      if (now - item.createdAt > this.#ttlMs) this.#items.delete(id);
    }
  }
}

export class RecentKeySet {
  readonly #items = new Map<string, number>();
  readonly #maxSize: number;
  readonly #ttlMs: number;

  constructor(maxSize: number, ttlMs: number) {
    this.#maxSize = maxSize;
    this.#ttlMs = ttlMs;
  }

  get size(): number {
    this.cleanupExpired();
    return this.#items.size;
  }

  delete(key: string): void {
    this.#items.delete(key);
  }

  hasOrAdd(key: string, now = Date.now()): boolean {
    this.cleanupExpired(now);
    if (this.#items.has(key)) return true;

    while (this.#items.size >= this.#maxSize) {
      const oldestKey = this.#items.keys().next().value as string | undefined;
      if (!oldestKey) break;
      this.#items.delete(oldestKey);
    }

    this.#items.set(key, now);
    return false;
  }

  cleanupExpired(now = Date.now()): void {
    for (const [key, createdAt] of this.#items) {
      if (now - createdAt > this.#ttlMs) this.#items.delete(key);
    }
  }
}

export class AsyncLimiter {
  #active = 0;
  readonly #waiters: Array<() => void> = [];
  readonly #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  get queued(): number {
    return this.#waiters.length;
  }

  get active(): number {
    return this.#active;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.#active < this.#limit) {
      this.#active += 1;
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      this.#waiters.push(() => {
        this.#active += 1;
        resolve();
      });
    });
  }

  private release(): void {
    this.#active -= 1;
    const next = this.#waiters.shift();
    if (next) next();
  }
}
