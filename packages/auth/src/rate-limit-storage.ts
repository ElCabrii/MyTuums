import type { BetterAuthOptions } from "better-auth";

/**
 * Better Auth 1.7 requires only the atomic `consume`; `get`/`set` stay so the
 * counter tests can seed and inspect a window directly.
 */
export type AuthRateLimitStorage = NonNullable<
  NonNullable<BetterAuthOptions["rateLimit"]>["customStorage"]
> & {
  get(key: string): Promise<{ key: string; count: number; lastRequest: number } | null>;
  set(key: string, value: { key: string; count: number; lastRequest: number }): Promise<void>;
};

export interface AuthCounterNamespace {
  getByName(name: string): {
    consume(rule: {
      window: number;
      max: number;
    }): Promise<{ allowed: boolean; retryAfter: number | null }>;
    get(): Promise<{ count: number; lastRequest: number } | null>;
    set(value: { count: number; lastRequest: number }): Promise<void>;
  };
}

/** Retain Better Auth's endpoint policies and IP normalization, replacing only storage. */
export function createAuthRateLimitStorage(counters: AuthCounterNamespace): AuthRateLimitStorage {
  async function counter(key: string) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(["auth", key])),
    );
    const name = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    return counters.getByName(name);
  }
  return {
    async consume(key, rule) {
      return (await counter(key)).consume(rule);
    },
    async get(key) {
      const value = await (await counter(key)).get();
      return value ? { key, ...value } : null;
    },
    async set(key, value) {
      await (await counter(key)).set({ count: value.count, lastRequest: value.lastRequest });
    },
  };
}
