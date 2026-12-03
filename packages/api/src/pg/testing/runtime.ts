import { createPgAuth } from "@my-tuums/auth/pg";
import { createTestAuth, testHelpers as resolveTestHelpers } from "@my-tuums/auth/testing";
import type { OutgoingEmail } from "@my-tuums/auth";
import { createPgTestDatabase } from "@my-tuums/db/pg/testing";
import { afterAll } from "vitest";
import { createAppealTokenSigner } from "../../appeal-token.js";

/** The Postgres twin of `../../testing/runtime.ts`: one local test database per file. */
const local = await createPgTestDatabase();
export const db = local.database;
export const webOrigin = "http://localhost:3001";
const secret = "vitest-integration-secret-at-least-32-chars";
export const appealToken = createAppealTokenSigner(secret);
export const authEmails: OutgoingEmail[] = [];
export const auth = createPgAuth({
  db,
  origin: webOrigin,
  secret,
  // The app's limiter lives in a Durable Object and has its own tests.
  rateLimitStorage: {
    consume: () => Promise.resolve({ allowed: true, retryAfter: null }),
    get: () => Promise.resolve(null),
    set: () => Promise.resolve(),
  },
  sendEmail: (email) => {
    authEmails.push(email);
    return Promise.resolve();
  },
});
export const authTest = createTestAuth(db, webOrigin, secret, "pg");
export const testHelpers = () => resolveTestHelpers(authTest);

let closing: Promise<void> | undefined;
export function closeDb(): Promise<void> {
  closing ??= local.drop();
  return closing;
}
afterAll(closeDb);
