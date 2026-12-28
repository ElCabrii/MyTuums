import { createAuth } from "@my-tuums/auth";
import { createTestAuth, testHelpers as resolveTestHelpers } from "@my-tuums/auth/testing";
import type { AuthOptions, OutgoingEmail } from "@my-tuums/auth";
import { createPgTestDatabase } from "@my-tuums/db/testing";
import { afterAll } from "vitest";
import { createAuthRateLimitStorage } from "@my-tuums/auth/rate-limit-storage";
import { createAppealTokenSigner } from "../appeal-token.js";
import { createMatchCardTokenSigner } from "../match-card.js";
import { createSteamGameCardTokenSigner } from "../steam-game-card.js";

/** One local test database per file. */
export const local = await createPgTestDatabase();
export const db = local.database;
export const webOrigin = "http://localhost:3001";
const secret = "vitest-integration-secret-at-least-32-chars";
export const appealToken = createAppealTokenSigner(secret);
export const matchCardToken = createMatchCardTokenSigner(secret);
export const steamGameCardToken = createSteamGameCardTokenSigner(secret);
export const authEmails: OutgoingEmail[] = [];
function createMemoryAuthStorage() {
  const counters = new Map<string, { count: number; lastRequest: number }>();
  return createAuthRateLimitStorage({
    getByName(name: string) {
      return {
        consume(rule: { window: number; max: number }) {
          const now = Date.now();
          const current = counters.get(name);
          if (!current || now - current.lastRequest > rule.window * 1000) {
            counters.set(name, { count: 1, lastRequest: now });
            return Promise.resolve({ allowed: true, retryAfter: null });
          }
          if (current.count >= rule.max) {
            return Promise.resolve({
              allowed: false,
              retryAfter: Math.ceil((rule.window * 1000 - (now - current.lastRequest)) / 1000),
            });
          }
          current.count += 1;
          return Promise.resolve({ allowed: true, retryAfter: null });
        },
        get: () => Promise.resolve(counters.get(name) ?? null),
        set: (value: { count: number; lastRequest: number }) => {
          counters.set(name, value);
          return Promise.resolve();
        },
      };
    },
  });
}

/** The production configuration on this file's database; tests override only what they are about. */
export const createRuntimeAuth = (overrides: Partial<AuthOptions> = {}) =>
  createAuth({
    db,
    origin: webOrigin,
    secret,
    // An in-memory fixed window: the app's limiter is a Durable Object, but
    // Better Auth's own endpoint budgets are the security control under test.
    rateLimitStorage: createMemoryAuthStorage(),
    sendEmail: (email) => {
      authEmails.push(email);
      return Promise.resolve();
    },
    ...overrides,
  });
export const auth = createRuntimeAuth();
/** The production instance with every social provider configured, for the OAuth callback tests. */
const fakeCredentials = { clientId: "test-client-id", clientSecret: "test-client-secret" };
export const providerAuth = createRuntimeAuth({
  providers: { google: fakeCredentials, discord: fakeCredentials, twitch: fakeCredentials },
  // Every test starts a sign-in from one IP; the sign-in budget is not what these pin.
  rateLimitEnabled: false,
});
export const authTest = createTestAuth(db, webOrigin, secret);
export const testHelpers = () => resolveTestHelpers(authTest);

let closing: Promise<void> | undefined;
export function closeDb(): Promise<void> {
  closing ??= local.drop();
  return closing;
}
afterAll(closeDb);
