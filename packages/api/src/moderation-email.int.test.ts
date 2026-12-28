import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { EmailDeliveryError, type OutgoingEmail } from "@my-tuums/auth";
import { moderationAction, moderationEmail, post, user } from "@my-tuums/db/schema";
import {
  anonContext,
  createTestUser,
  failWrites,
  setUserRole,
  truncateAll,
} from "./testing/harness.js";
import { closeDb } from "./testing/runtime.js";
import { createAppealTokenSigner } from "./appeal-token.js";
import { removePostEffect, restorePostEffect } from "./moderation-actions.js";
import {
  cleanupModerationEmails,
  deliverModerationEmails,
  moderationEmailInsert,
} from "./moderation-email.js";

beforeEach(truncateAll);
afterAll(closeDb);

async function removal() {
  const author = await createTestUser();
  const actor = await createTestUser();
  await setUserRole(actor.id, "moderator");
  const [target] = await anonContext.db
    .insert(post)
    .values({
      authorId: author.id,
      content: "Committed moderation snapshot",
    })
    .returning();
  const args = {
    postId: target.id,
    actorId: actor.id,
    actorRole: "moderator",
    reason: "Synthetic moderation reason",
  };
  return { author, actor, target, args };
}

it("recovers a committed removal after losing its in-memory notice", async () => {
  const { author, target, args } = await removal();
  await anonContext.db.update(user).set({ localePreference: "fr" }).where(eq(user.id, author.id));
  await removePostEffect(anonContext, args);
  await anonContext.db.update(post).set({ content: "Later content" }).where(eq(post.id, target.id));
  const delivered: OutgoingEmail[] = [];
  // The appeal link carries the deployment's own origin and signature.
  const appealToken = createAppealTokenSigner("isolated-test-appeal-secret-at-least-32-chars");
  const context = {
    ...anonContext,
    webOrigin: "https://preview.example.test",
    appealToken,
    emailSender: {
      send(email: OutgoingEmail) {
        delivered.push(email);
        return Promise.resolve();
      },
    },
  };
  expect(await deliverModerationEmails(context)).toEqual({ sent: 1, retry: 0, failed: 0 });
  expect(delivered).toHaveLength(1);
  expect(delivered[0].text).toContain("Committed moderation snapshot");
  expect(delivered[0].text).not.toContain("Later content");
  expect(delivered[0].html).toContain('lang="fr"');
  const actionUrl = delivered[0].text.match(
    /https:\/\/preview\.example\.test\/appeal\?token=([^\s]+)/,
  )?.[1];
  expect(actionUrl).toBeDefined();
  expect(await appealToken.verify(actionUrl!)).toMatchObject({
    userId: author.id,
    purpose: "appeal",
  });
  expect(await anonContext.appealToken.verify(actionUrl!)).toBeNull();
  expect(await anonContext.db.select().from(moderationEmail)).toEqual([]);
});

it("rolls back the moderation action when its durable notice cannot be stored", async () => {
  const { target, args } = await removal();
  const undoNotice = await failWrites("insert on moderation_email");
  try {
    await expect(removePostEffect(anonContext, args)).rejects.toThrow();
    const [unchanged] = await anonContext.db.select().from(post).where(eq(post.id, target.id));
    expect(unchanged.removedAt).toBeNull();
    expect(await anonContext.db.select().from(moderationAction)).toEqual([]);
  } finally {
    await undoNotice();
  }
});

it("retains recipient order while a temporary refusal backs off", async () => {
  const { target, actor, args } = await removal();
  await removePostEffect(anonContext, args);
  await restorePostEffect(anonContext, {
    postId: target.id,
    actorId: actor.id,
    actorRole: "moderator",
  });
  let attempts = 0;
  const delivered: OutgoingEmail[] = [];
  const context = {
    ...anonContext,
    emailSender: {
      send(email: OutgoingEmail) {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new EmailDeliveryError(true));
        delivered.push(email);
        return Promise.resolve();
      },
    },
  };
  const diagnostics = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await deliverModerationEmails(context)).toEqual({ sent: 0, retry: 1, failed: 0 });
    expect(await deliverModerationEmails(context)).toEqual({ sent: 0, retry: 0, failed: 0 });
    expect(delivered).toEqual([]);
    await anonContext.db.update(moderationEmail).set({ nextAttemptAt: new Date(0) });
    await deliverModerationEmails(context);
    await deliverModerationEmails(context);
    expect(delivered).toHaveLength(2);
    expect(delivered[0].subject).toContain("removed");
    expect(delivered[1].subject).toContain("restored");
    expect(await anonContext.db.select().from(moderationEmail)).toEqual([]);
  } finally {
    diagnostics.mockRestore();
  }
});

it("sends a sanction notice ahead of a full pass of reporter notices to the same person", async () => {
  const { author, args } = await removal();
  const reporterNotices = Array.from({ length: 25 }, () => crypto.randomUUID());
  for (const sourceId of reporterNotices) {
    await moderationEmailInsert(anonContext.db, {
      sourceId,
      recipientIds: [author.id],
      content: { kind: "case_resolved", outcome: "dismissed", note: null },
      fallbackLocale: "en",
    });
  }
  await removePostEffect(anonContext, args);

  const { calls, context } = sender("works");
  expect(await deliverModerationEmails(context)).toEqual({ sent: 25, retry: 0, failed: 0 });
  expect(calls[0].text).toContain("/appeal?token=");
  expect(await deliverModerationEmails(context)).toEqual({ sent: 1, retry: 0, failed: 0 });
  expect(await anonContext.db.select().from(moderationEmail)).toEqual([]);
});

/** One queued notice, set to `attempts` already made and due now. */
async function queuedAfter(attempts: number) {
  const { args } = await removal();
  await removePostEffect(anonContext, args);
  await anonContext.db.update(moderationEmail).set({ attempts, nextAttemptAt: new Date(0) });
}

function sender(outcome: "works" | "temporary refusal") {
  const calls: OutgoingEmail[] = [];
  return {
    calls,
    context: {
      ...anonContext,
      emailSender: {
        send(email: OutgoingEmail) {
          calls.push(email);
          return outcome === "works"
            ? Promise.resolve()
            : Promise.reject(new EmailDeliveryError(true));
        },
      },
    },
  };
}

it("still delivers a notice that has already failed six times", async () => {
  await queuedAfter(6);
  const { calls, context } = sender("works");
  expect(await deliverModerationEmails(context)).toEqual({ sent: 1, retry: 0, failed: 0 });
  expect(calls).toHaveLength(1);
  expect(await anonContext.db.select().from(moderationEmail)).toEqual([]);
});

it("makes a twelfth attempt, and gives up for good when it fails", async () => {
  await queuedAfter(11);
  const { calls, context } = sender("temporary refusal");
  const diagnostics = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await deliverModerationEmails(context)).toEqual({ sent: 0, retry: 0, failed: 1 });
    expect(calls).toHaveLength(1);
    const [row] = await anonContext.db.select().from(moderationEmail);
    expect(row).toMatchObject({ attempts: 12 });
    expect(row.failedAt).not.toBeNull();

    await anonContext.db.update(moderationEmail).set({ nextAttemptAt: new Date(0) });
    expect(await deliverModerationEmails(context)).toEqual({ sent: 0, retry: 0, failed: 0 });
    expect(calls).toHaveLength(1);
  } finally {
    diagnostics.mockRestore();
  }
});

it("tells the address an account left, on a retry too, never its new one", async () => {
  const account = await createTestUser();
  const left = account.session.user.email;
  await moderationEmailInsert(anonContext.db, {
    sourceId: "email-change:1",
    recipientIds: [account.id],
    content: { kind: "email_changed", to: left, at: Date.now() },
    fallbackLocale: "en",
  });
  await anonContext.db
    .update(user)
    .set({ email: "thief@example.com" })
    .where(eq(user.id, account.id));
  const diagnostics = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const outage = sender("temporary refusal");
    expect(await deliverModerationEmails(outage.context)).toMatchObject({ retry: 1 });
    await anonContext.db.update(moderationEmail).set({ nextAttemptAt: new Date(0) });
    const working = sender("works");
    expect(await deliverModerationEmails(working.context)).toMatchObject({ sent: 1 });
    expect([...outage.calls, ...working.calls].map(({ to }) => to)).toEqual([left, left]);
  } finally {
    diagnostics.mockRestore();
  }
});

it("does not retire a notice at eleven attempts", async () => {
  await queuedAfter(11);
  expect(await cleanupModerationEmails(anonContext.db)).toEqual({ removed: 0, failed: 0 });
});

it("retires a notice whose twelfth attempt was interrupted", async () => {
  await queuedAfter(12);
  expect(await cleanupModerationEmails(anonContext.db)).toEqual({ removed: 0, failed: 1 });
  const [row] = await anonContext.db.select().from(moderationEmail);
  expect(row.failedAt).not.toBeNull();
});

it("fences a late sender after an expired lease is recovered", async () => {
  const { args } = await removal();
  await removePostEffect(anonContext, args);
  const firstEntered = deferred();
  const secondEntered = deferred();
  const firstRelease = deferred();
  const secondRelease = deferred();
  let attempts = 0;
  const context = {
    ...anonContext,
    emailSender: {
      send() {
        attempts += 1;
        if (attempts === 1) {
          firstEntered.resolve();
          return firstRelease.promise;
        }
        secondEntered.resolve();
        return secondRelease.promise;
      },
    },
  };
  const first = deliverModerationEmails(context);
  let second: Promise<Awaited<ReturnType<typeof deliverModerationEmails>>> | undefined;
  try {
    await firstEntered.promise;
    expect(await deliverModerationEmails(context)).toEqual({ sent: 0, retry: 0, failed: 0 });
    await anonContext.db.update(moderationEmail).set({ leaseUntil: new Date(0) });
    second = deliverModerationEmails(context);
    await secondEntered.promise;
    const [claimed] = await anonContext.db.select().from(moderationEmail);
    firstRelease.resolve();
    await first;
    expect(await anonContext.db.select().from(moderationEmail)).toEqual([claimed]);
    secondRelease.resolve();
    await second;
    expect(await anonContext.db.select().from(moderationEmail)).toEqual([]);
  } finally {
    firstRelease.resolve();
    secondRelease.resolve();
    await Promise.all([first, second]);
  }
});

it("removes pending private content on account deletion and retention expiry", async () => {
  const first = await removal();
  await removePostEffect(anonContext, first.args);
  expect(await anonContext.db.select().from(moderationEmail)).toHaveLength(1);
  await anonContext.db.delete(user).where(eq(user.id, first.author.id));
  expect(await anonContext.db.select().from(moderationEmail)).toEqual([]);
  const second = await removal();
  await removePostEffect(anonContext, second.args);
  await anonContext.db.update(moderationEmail).set({ expiresAt: new Date(0) });
  expect(await cleanupModerationEmails(anonContext.db)).toEqual({ removed: 1, failed: 0 });
  expect(await anonContext.db.select().from(moderationEmail)).toEqual([]);
});

function deferred() {
  let release: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, resolve: () => release?.() };
}
