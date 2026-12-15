import { api } from "./testing/api.js";
import { closeDb } from "./testing/runtime.js";

import { eq, inArray } from "drizzle-orm";
import { moderationAction, post, user } from "@my-tuums/db/schema";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  anonContext,
  contextFor,
  createTestUser,
  freshSessionFor,
  seedPosts,
  setUserRole,
  truncateAll,
} from "./testing/harness.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

function byId(a: { id: string }, b: { id: string }): number {
  return a.id.localeCompare(b.id);
}

/**
 * The audit log is moderation evidence. Its actor link is `ON DELETE SET NULL`
 * and its target columns carry no foreign key at all, so deleting either
 * account (or the removed post it cascades to) must leave every row behind. A
 * switch to cascade would silently erase the trail.
 */
it("keeps moderation_action rows when the target's and then the actor's account are deleted", async () => {
  const author = await createTestUser();
  const modUser = await createTestUser();
  await setUserRole(modUser.id, "moderator");
  const mod = await freshSessionFor(modUser);
  const [seeded] = await seedPosts(author.id, 1);
  if (!seeded) throw new Error("expected a seeded post");

  await api.moderation.removePost(contextFor(mod), { postId: seeded.id, reason: "spam content" });
  await api.moderation.suspendUser(contextFor(mod), {
    userId: author.id,
    reason: "spam",
    durationSeconds: 3600,
  });

  const db = anonContext.db;
  const before = await db
    .select()
    .from(moderationAction)
    .where(eq(moderationAction.actorId, mod.id));
  expect(before.map((row) => row.action).sort()).toEqual(["post_removed", "user_suspended"]);

  // The target goes first. Its post cascades away with it; the audit rows stay
  // exactly what they were.
  await db.delete(user).where(eq(user.id, author.id));
  expect(await db.select().from(post).where(eq(post.id, seeded.id))).toEqual([]);
  const afterTarget = await db.select().from(moderationAction);
  expect(afterTarget.sort(byId)).toEqual(before.sort(byId));

  // Then the actor: only the link to the deleted account breaks.
  await db.delete(user).where(eq(user.id, mod.id));
  const afterActor = await db
    .select()
    .from(moderationAction)
    .where(
      inArray(
        moderationAction.id,
        before.map((row) => row.id),
      ),
    );
  expect(afterActor.sort(byId)).toEqual(
    before.map((row) => ({ ...row, actorId: null })).sort(byId),
  );
});
