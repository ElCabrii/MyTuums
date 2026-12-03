import { call } from "@orpc/server";
import { ORPCError } from "@orpc/server";
import { describe, expect, it } from "vitest";
import { NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import { appRouter } from "./router.js";
import { containsNul } from "./procedures.js";
import type { Context } from "./context.js";

/** The one input check every base carries: a NUL anywhere in any input. */
const NUL = "hello\u0000world";

/** A context that never reaches a handler: the guard fires first. */
const context = {
  db: {} as never,
  session: null,
  requestId: "nul-test",
  rateLimiter: { consume: () => Promise.resolve({ allowed: true, retryAfterSeconds: null }) },
  storage: null,
  videoUploads: null,
  videoJobs: null,
  linkTransport: {
    lookup: () => Promise.resolve([]),
    fetch: () => Promise.reject(new Error("unused")),
  },
  emailSender: { send: () => Promise.resolve() },
  messageNotifier: null,
  webOrigin: "http://localhost:3001",
  appealToken: { sign: () => Promise.resolve(""), verify: () => Promise.resolve(null) },
} as unknown as Context;

function proceduresIn(
  router: object,
  path: string[] = [],
  found: Array<{ path: string; procedure: object }> = [],
) {
  for (const [key, value] of Object.entries(router as Record<string, unknown>)) {
    if (value && typeof value === "object") {
      if ("~orpc" in value) found.push({ path: [...path, key].join("."), procedure: value });
      else proceduresIn(value, [...path, key], found);
    }
  }
  return found;
}

const nulMessage = (error: unknown) =>
  error instanceof ORPCError && error.message === NULL_CHARACTER_MESSAGE;

describe("the central NUL input check", () => {
  it("finds a NUL at any depth, and skips File bytes and the search query", () => {
    expect(containsNul(NUL)).toBe(true);
    expect(containsNul({ a: [1, { b: NUL }] })).toBe(true);
    expect(containsNul({ file: new File([new Uint8Array([0])], "a.png") })).toBe(false);
    expect(containsNul({ q: NUL })).toBe(false);
    expect(containsNul({ outer: { q: NUL } })).toBe(true);
    expect(containsNul({ a: 1, b: null })).toBe(false);
  });

  it.each([
    ["base", appRouter.moderation.appealOpen, { token: "a".repeat(40), reason: NUL }],
    ["protected", appRouter.user.follow, { userId: NUL }],
    ["public read", appRouter.game.bySlug, { slug: NUL }],
    ["moderator", appRouter.moderation.removePost, { postId: crypto.randomUUID(), reason: NUL }],
  ] as const)("refuses a NUL on the %s base", async (_base, procedure, input) => {
    await expect(call(procedure as never, input as never, { context })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: NULL_CHARACTER_MESSAGE,
    });
  });

  it("walks every procedure in the router and never accepts a NUL input", async () => {
    const procedures = proceduresIn(appRouter);
    expect(procedures.length).toBeGreaterThan(40);
    // Any property a schema reads is a NUL string: enough for string fields to
    // validate and reach the guard, and required non-string fields to be a
    // validation refusal instead — never an accepted call.
    const probe = new Proxy(
      {},
      {
        get: (_target, property) => (property === "then" ? undefined : NUL),
        ownKeys: () => [],
      },
    );
    let guarded = 0;
    for (const { path, procedure } of procedures) {
      const outcome = await call(procedure as never, probe as never, { context }).then(
        () => "accepted",
        (error: unknown) => (nulMessage(error) ? "guarded" : "refused"),
      );
      expect(outcome, path).not.toBe("accepted");
      if (outcome === "guarded") guarded += 1;
    }
    expect(guarded).toBeGreaterThan(0);
  });
});
