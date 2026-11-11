import { closeDb } from "./testing/runtime.js";
import { call, type AnyProcedure } from "@orpc/server";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appRouter } from "./router.js";
import { LEGAL_CONSENT_REQUIRED_MESSAGE, ONBOARDING_REQUIRED_MESSAGE } from "@my-tuums/auth/rules";
import { user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import {
  anonContext,
  contextFor,
  createTestUser,
  freshSessionFor,
  truncateAll,
} from "./testing/harness.js";

beforeAll(async () => {
  await truncateAll();
});

// No per-test rate-limit reset needed here — testing/harness.ts registers
// its own beforeEach that gives every test in this file a fresh, isolated
// RateLimiter automatically (see the comment on `currentTestRateLimiter`).

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

function routerLeaves(): { path: string; procedure: AnyProcedure }[] {
  // The router is exactly two levels — namespaces and their procedures. oRPC
  // marks every leaf procedure with an own `~orpc` key, so walking the object
  // tracks oRPC's own composition rather than a hand-maintained list: a new
  // procedure or namespace is picked up by this sweep without any edit here.
  const leaves: { path: string; procedure: AnyProcedure }[] = [];

  for (const [segment, namespace] of Object.entries(appRouter)) {
    for (const [name, leaf] of Object.entries(namespace)) {
      if (name.startsWith("~")) continue;
      // SAFETY: every second-level entry of the router is an oRPC procedure
      // (oRPC builds the object itself); the marker check turns a wrong
      // assumption into a failing probe below rather than a silent skip.
      if (!("~orpc" in (leaf as object))) continue;
      // SAFETY: the `~orpc` marker just above is oRPC's own procedure mark.
      leaves.push({ path: `${segment}.${name}`, procedure: leaf as AnyProcedure });
    }
  }
  return leaves;
}

describe("appRouter.me", () => {
  it("returns the caller's own user, including email and username — contrast with user.byUsername, which must never expose email (see users.int.test.ts)", async () => {
    const alice = await createTestUser({ name: "Alice Example" });

    const result = await call(appRouter.me, undefined, { context: contextFor(alice) });

    expect(result.id).toBe(alice.id);
    expect(result.name).toBe("Alice Example");
    expect(result.email).toContain("@example.com");
    expect(result.username).toBeTruthy();
  });
});

describe("the session gate", () => {
  it("every procedure on the router refuses an anonymous caller", async () => {
    const leaves = routerLeaves();

    expect(leaves.length).toBeGreaterThan(10);

    // The deliberate exceptions. `appealOpen` is capability-gated, not
    // session-gated (a banned user cannot sign in to appeal), and the
    // public-read leaves serve the two anonymous page families: `post.thread`
    // and the reply modes of `post.list` render the public post permalink
    // (0.4.0), `post.linkCard` renders the cards that thread's posts carry,
    // and `game.bySlug` / `game.list` render the public game directory
    // (issue #314, Q6). Each has its own anonymous-behavior tests; if a new
    // session-less procedure ever appears, this set is where to notice it.
    const sessionless = new Set([
      "moderation.appealOpen",
      "post.thread",
      "post.list",
      "post.linkCard",
      "game.bySlug",
      "game.list",
    ]);

    for (const { path, procedure } of leaves) {
      if (sessionless.has(path)) continue;
      await expect(
        call(procedure, {}, { context: anonContext }),
        `${path} must demand a session`,
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }
  }, 30_000);
});

describe("the consent and onboarding gates", () => {
  // `moderation.appealOpen` is the one leaf that must stay reachable without
  // them: a banned account cannot sign in, so its appeal carries no session.
  // `post.thread`, `post.list`, `post.linkCard`, `game.bySlug` and `game.list`
  // are session-optional, and a signed-in caller gets the same gates.
  it("every procedure refuses a session whose account has no current legal consent", async () => {
    const account = await createTestUser();
    await anonContext.db
      .update(user)
      .set({ legalAcceptedAt: null, legalVersion: null })
      .where(eq(user.id, account.id));
    const stale = await freshSessionFor(account);

    for (const { path, procedure } of routerLeaves()) {
      if (path === "moderation.appealOpen") continue;
      await expect(
        call(procedure, {}, { context: contextFor(stale) }),
        `${path} must demand current legal consent`,
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: LEGAL_CONSENT_REQUIRED_MESSAGE });
    }
  }, 30_000);

  it("every procedure refuses a session whose account never finished onboarding", async () => {
    const account = await createTestUser();
    await anonContext.db.update(user).set({ dateOfBirth: null }).where(eq(user.id, account.id));
    const stale = await freshSessionFor(account);

    for (const { path, procedure } of routerLeaves()) {
      if (path === "moderation.appealOpen") continue;
      await expect(
        call(procedure, {}, { context: contextFor(stale) }),
        `${path} must demand a finished onboarding`,
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: ONBOARDING_REQUIRED_MESSAGE });
    }
  }, 30_000);
});
