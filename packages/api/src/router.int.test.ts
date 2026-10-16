import { closeDb } from "./testing/runtime.js";
import { call, type AnyProcedure } from "@orpc/server";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { LEGAL_VERSION } from "@my-tuums/auth/rules";
import { MESSAGE_VOICE_MAX_BYTES, POST_MAX_LENGTH } from "./constants.js";
import { appRouter } from "./router.js";
import { anonContext, contextFor, createTestUser, truncateAll } from "./testing/harness.js";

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

describe("appRouter.client.config", () => {
  it("serves app clients the deployment policy and the enforced limits without a session", async () => {
    const config = await call(appRouter.client.config, undefined, {
      context: {
        ...anonContext,
        clientPolicy: {
          minimumVersions: { android: "1.2.0" },
          appleSignIn: false,
          pushChannels: ["webpush"],
        },
      },
    });

    expect(config.minimumVersions).toEqual({ android: "1.2.0", ios: null, desktop: null });
    expect(config.features).toEqual({ appleSignIn: false, pushChannels: ["webpush"] });
    expect(config.legal.version).toBe(LEGAL_VERSION);
    // The published limits are the enforced constants, not copies of them.
    expect(config.limits.post.maxLength).toBe(POST_MAX_LENGTH);
    expect(config.limits.message.voice.maxBytes).toBe(MESSAGE_VOICE_MAX_BYTES);
  });
});

/**
 * The router is exactly two levels — namespaces and their procedures. oRPC
 * marks every leaf procedure with an own `~orpc` key, so walking the object
 * tracks oRPC's own composition rather than a hand-maintained list: a new
 * procedure or namespace is picked up by these sweeps without any edit here.
 */
function routerLeaves() {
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
      "client.config",
      // App sign-in's code exchange: the code plus PKCE verifier is the
      // capability, and the caller has no session yet (app-auth.int.test.ts).
      "appAuth.exchange",
    ]);

    for (const { path, procedure } of leaves) {
      if (sessionless.has(path)) continue;
      await expect(
        call(procedure, {}, { context: anonContext }),
        `${path} must demand a session`,
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }
  }, 30_000);

  it("only the consent-exempt procedures serve an account that owes legal consent", async () => {
    // `sessionProcedure` skips the consent and onboarding gates so an account
    // can read its own state, accept, finish onboarding and end its sessions
    // (the native client program). Everything else must refuse it.
    const exempt = new Set([
      "session.list",
      "session.revoke",
      "session.signOut",
      "account.state",
      "account.acceptLegal",
      "account.completeOnboarding",
      "account.requestDeletion",
      "account.confirmDeletion",
      // Not session-gated at all; see the sweep above.
      "moderation.appealOpen",
      "client.config",
      "appAuth.exchange",
    ]);
    const account = await createTestUser();
    const owing = {
      ...contextFor(account),
      session: {
        ...account.session,
        user: { ...account.session.user, legalAcceptedAt: null, legalVersion: null },
      },
    };

    for (const { path, procedure } of routerLeaves()) {
      const [outcome] = await Promise.allSettled([call(procedure, {}, { context: owing })]);
      const heldForConsent =
        outcome.status === "rejected" &&
        z
          .object({ data: z.object({ code: z.literal("LEGAL_CONSENT_REQUIRED") }) })
          .safeParse(outcome.reason).success;
      expect(heldForConsent, path).toBe(!exempt.has(path));
    }
  }, 30_000);
});
