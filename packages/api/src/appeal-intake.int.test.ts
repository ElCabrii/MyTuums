import { api } from "./testing/api.js";
import { closeDb } from "./testing/runtime.js";
/**
 * Focused tests for the appeal-intake module.
 *
 * The end-to-end behaviour of `moderation.appealOpen` — every refusal message,
 * both rate budgets, the token checks, the appealability gates — is pinned
 * through the procedure in `moderation.int.test.ts` and stays there: the
 * procedure is the interface its callers use. What lives here is what a single
 * call cannot show:
 *
 * - the two sources normalising to the SAME appeal target, so an action
 *   appealed through one capability is closed to the other;
 * - concurrent opens, where Postgres serializes intake
 *   and the database constraints remain the final exactly-once backstop.
 *
 * Everything runs against real Postgres. The concurrency tests deliberately
 * use real calls rather than a stubbed lock: what is being verified is that
 * callers serialize their conditional inserts and still produce one
 * appeal with caller-facing refusals for every loser.
 */
import { randomUUID } from "node:crypto";

import { desc, eq } from "drizzle-orm";
import { appeal, moderationAction, post } from "@my-tuums/db/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { appealToken } from "./testing/runtime.js";
import { removePostEffect } from "./moderation-actions.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  postTarget,
  setUserRole,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** A removed post and the `post_removed` row an appeal against it contests. */
async function removedPost(author: TestUser): Promise<{ postId: string; actionId: string }> {
  const moderator = await createTestUser();
  await setUserRole(moderator.id, "moderator");
  const [row] = await anonContext.db
    .insert(post)
    .values({ authorId: author.id, content: `intake fixture ${randomUUID()}` })
    .returning({ id: post.id });
  await removePostEffect(anonContext, {
    postId: row.id,
    actorId: moderator.id,
    actorRole: "moderator",
    reason: "spam",
  });
  const [action] = await anonContext.db
    .select({ id: moderationAction.id })
    .from(moderationAction)
    .where(postTarget(row.id))
    .orderBy(desc(moderationAction.createdAt), desc(moderationAction.id))
    .limit(1);
  return { postId: row.id, actionId: action.id };
}

/** An email link for an action, minted the way `deliverModerationEmails` does. */
function link(actionId: string, userId: string): Promise<string> {
  return appealToken.sign({
    purpose: "appeal",
    actionId,
    userId,
    nonce: randomUUID(),
    iat: Math.floor(Date.now() / 1000),
  });
}

/** Every appeal row against one action — the exactly-once assertion's subject. */
async function appealsFor(actionId: string): Promise<{ id: string; tokenNonce: string }[]> {
  return anonContext.db
    .select({ id: appeal.id, tokenNonce: appeal.tokenNonce })
    .from(appeal)
    .where(eq(appeal.actionId, actionId));
}

describe("appeal intake — one target from two sources", () => {
  it("an appeal opened from the removed-post stub closes the email link for the same action", async () => {
    const author = await createTestUser();
    const { postId, actionId } = await removedPost(author);

    const opened = await api.moderation.appealOpen(contextFor(author), {
      postId,
      reason: "Appealing from the stub",
    });
    expect(opened.status).toBe("open");

    // The link names the same action, so it must meet the open appeal the
    // stub created — the sources differ, the target they normalise to does not.
    await expect(
      api.moderation.appealOpen(anonContext, {
        token: await link(actionId, author.id),
        reason: "Appealing the same removal by link",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "There's already an open appeal for this action.",
    });

    expect(await appealsFor(actionId)).toHaveLength(1);
    await anonContext.db.delete(appeal);
  });
});

describe("appeal intake — concurrent exactly-once", () => {
  const refusalSchema = z.object({ code: z.string(), message: z.string() });
  /**
   * The refusal depends on whether the loser presented the winning nonce or a
   * different link for the same action. Either way it must get a caller-facing
   * BAD_REQUEST after the transaction observes the winner.
   */
  const LOSER_MESSAGES = [
    "This appeal link has already been used.",
    "There's already an open appeal for this action.",
  ];

  function refusals<Result>(results: PromiseSettledResult<Result>[]) {
    return results
      .filter((result) => result.status === "rejected")
      .map((result) => refusalSchema.parse(result.reason));
  }

  it("distinct links racing the same action: exactly one appeal, every loser a BAD_REQUEST", async () => {
    const author = await createTestUser();
    const { actionId } = await removedPost(author);

    // Eight fresh links — distinct nonces, so each spends its own budget. The
    // Transaction locks serialize their eligibility checks; the open-per-action index
    // remains the database backstop.
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, async (_, i) =>
        api.moderation.appealOpen(anonContext, {
          token: await link(actionId, author.id),
          reason: `Racing appeal number ${String(i)}`,
        }),
      ),
    );

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await appealsFor(actionId)).toHaveLength(1);
    for (const refusal of refusals(results)) {
      expect(refusal.code).toBe("BAD_REQUEST");
      expect(LOSER_MESSAGES).toContain(refusal.message);
    }

    await anonContext.db.delete(appeal);
  });

  it("one link replayed concurrently: the nonce is spent once, every loser a BAD_REQUEST", async () => {
    const author = await createTestUser();
    const { actionId } = await removedPost(author);
    const token = await link(actionId, author.id);

    // The same link eight times — all serialize their conditional insert and then see
    // the winning nonce as spent. The unique `token_nonce` column remains the
    // database backstop. All eight share one rate-limit key
    // (`report:appeal:<nonce>`), which the report tier's 20/min clears.
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        api.moderation.appealOpen(anonContext, {
          token,
          reason: "Replaying one link concurrently",
        }),
      ),
    );

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rows = await appealsFor(actionId);
    expect(rows).toHaveLength(1);
    for (const refusal of refusals(results)) {
      expect(refusal.code).toBe("BAD_REQUEST");
      expect(refusal.message).toBe("This appeal link has already been used.");
    }

    await anonContext.db.delete(appeal);
  });
});

describe("appeal intake — stored action and replay guards", () => {
  it("orders tied actions by ID and ignores newer removals against another post", async () => {
    const author = await createTestUser();
    const first = await removedPost(author);
    const second = await removedPost(author);
    const [oldAction] = await anonContext.db
      .select()
      .from(moderationAction)
      .where(eq(moderationAction.id, first.actionId));
    if (!oldAction) throw new Error("missing removal fixture");
    const newerId = "ffffffff-ffff-4fff-bfff-ffffffffffff";
    await anonContext.db.insert(moderationAction).values({
      ...oldAction,
      id: newerId,
    });

    await expect(
      api.moderation.appealOpen(anonContext, {
        token: await link(first.actionId, author.id),
        reason: "This is the older action",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "A newer moderation action has superseded this one.",
    });
    expect(await appealsFor(first.actionId)).toHaveLength(0);
    const opened = await api.moderation.appealOpen(anonContext, {
      token: await link(newerId, author.id),
      reason: "This is the governing action",
    });
    expect(opened.status).toBe("open");
    expect(
      (
        await api.moderation.appealOpen(anonContext, {
          token: await link(second.actionId, author.id),
          reason: "This is a different post",
        })
      ).status,
    ).toBe("open");
    await anonContext.db.delete(appeal);
  });

  it("gives a spent nonce precedence across actions and refuses a fresh link after final review", async () => {
    const author = await createTestUser();
    const first = await removedPost(author);
    const second = await removedPost(author);
    const nonce = randomUUID();
    const tokenFor = (actionId: string) =>
      appealToken.sign({
        purpose: "appeal",
        actionId,
        userId: author.id,
        nonce,
        iat: Math.floor(Date.now() / 1000),
      });
    const opened = await api.moderation.appealOpen(anonContext, {
      token: await tokenFor(first.actionId),
      reason: "The first action's appeal",
    });
    await api.moderation.appealOpen(anonContext, {
      token: await link(second.actionId, author.id),
      reason: "The second action's appeal",
    });
    await expect(
      api.moderation.appealOpen(anonContext, {
        token: await tokenFor(second.actionId),
        reason: "A nonce spent on a different action",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This appeal link has already been used.",
    });
    await anonContext.db
      .update(appeal)
      .set({ status: "upheld" })
      .where(eq(appeal.id, opened.appealId));
    await expect(
      api.moderation.appealOpen(anonContext, {
        token: await link(first.actionId, author.id),
        reason: "A fresh link after a final review",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This action has already been appealed, and the review is final.",
    });
    expect(await appealsFor(first.actionId)).toHaveLength(1);
    expect(await appealsFor(second.actionId)).toHaveLength(1);
    await anonContext.db.delete(appeal);
  });
});

describe("appeal intake — the removed-post budget", () => {
  it("is spent by the author only: a stranger who knows the post id cannot drain it", async () => {
    const [author, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    const { postId, actionId } = await removedPost(author);
    const charged: string[] = [];
    const recording = {
      consume: (key: string, policy: Parameters<typeof anonContext.rateLimiter.consume>[1]) => {
        charged.push(key);
        return anonContext.rateLimiter.consume(key, policy);
      },
    };

    for (let attempt = 0; attempt < 25; attempt += 1) {
      await expect(
        api.moderation.appealOpen(contextFor(stranger, recording), {
          postId,
          reason: "Not my post to appeal",
        }),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "You can only appeal your own posts.",
      });
    }
    expect(charged).toEqual([]);

    await api.moderation.appealOpen(contextFor(author, recording), {
      postId,
      reason: "Appealing my own post",
    });
    expect(charged).toEqual([`report:appeal:${actionId}`]);
  });
});
