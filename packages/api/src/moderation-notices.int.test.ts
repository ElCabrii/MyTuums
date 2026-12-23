import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { EmailDeliveryError, type OutgoingEmail } from "@my-tuums/auth";
import {
  conversation,
  conversationParticipant,
  message,
  moderationEmail,
  post,
  report,
  user,
} from "@my-tuums/db/schema";
import { banUser, removePost, restorePost, suspendUser } from "./moderation-actions.js";
import { deliverModerationEmails } from "./moderation-email.js";
import { reportContent } from "./moderation.js";
import { getModerationCase, resolveModerationCase } from "./moderation-queue.js";
import {
  anonContext,
  createTestUser,
  seedPosts,
  setUserBan,
  setUserRole,
  truncateAll,
} from "./testing/harness.js";
import { closeDb, db } from "./testing/runtime.js";

/** Who is told about a removal, a suspension or a ban, and what each of them learns. */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const REASON = "Private words about the sanctioned person";
const OWN_INITIATIVE = "on our own initiative";
const AFTER_REPORT = "after a report";

function outbox(refuse?: (email: OutgoingEmail) => boolean) {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    context: {
      ...anonContext,
      emailSender: {
        send(email: OutgoingEmail) {
          if (refuse?.(email)) return Promise.reject(new EmailDeliveryError(true));
          sent.push(email);
          return Promise.resolve();
        },
      },
    },
  };
}

async function person() {
  const { id, session } = await createTestUser({ name: `Person ${randomUUID()}` });
  return { id, name: session.user.name, email: session.user.email };
}

async function people() {
  const [subject, moderator] = [await person(), await person()];
  await setUserRole(moderator.id, "staff");
  const [target] = await seedPosts(subject.id, 1);
  return {
    subject,
    actor: { actorId: moderator.id, actorRole: "staff", reason: REASON },
    postId: target.id,
  };
}
type People = Awaited<ReturnType<typeof people>>;
type Context = ReturnType<typeof outbox>["context"];

const decisions = [
  {
    decision: "post removal",
    targetType: "post" as const,
    targetOf: ({ postId }: People) => postId,
    decide: (context: Context, { postId, actor }: People) =>
      removePost(context, { postId, ...actor }),
  },
  {
    decision: "suspension",
    targetType: "user" as const,
    targetOf: ({ subject }: People) => subject.id,
    decide: (context: Context, { subject, actor }: People) =>
      suspendUser(context, { userId: subject.id, durationSeconds: 3600, ...actor }),
  },
  {
    decision: "ban",
    targetType: "user" as const,
    targetOf: ({ subject }: People) => subject.id,
    decide: (context: Context, { subject, actor }: People) =>
      banUser(context, { userId: subject.id, ...actor }),
  },
];

describe.each(decisions)("$decision", ({ targetType, targetOf, decide }) => {
  it("tells each open reporter once, after the request, and nothing about the decision", async () => {
    const scene = await people();
    const targetId = targetOf(scene);
    const [first, second, answered, elsewhere, banned] = await Promise.all([
      person(),
      person(),
      person(),
      person(),
      person(),
    ]);
    const file = (reporterId: string, id = targetId) =>
      reportContent(db, { reporterId, targetType, targetId: id, reason: "hate_speech" });
    await file(answered.id);
    await db.update(report).set({ resolvedAt: new Date(), resolvedOutcome: "dismissed" });
    // Reporting twice is still one report, and one email.
    await file(first.id);
    await file(first.id);
    await file(second.id);
    await file(banned.id);
    const other = await people();
    await file(elsewhere.id, targetOf(other));
    // A sanctioned reporter is told, as they are when a report is dismissed.
    await setUserBan(banned.id, { reason: "spam", expiresAt: null });

    const { sent, context } = outbox();
    await decide(context, scene);
    // The moderator waited for the sanctioned person's email only.
    expect(sent.map((email) => email.to)).toEqual([scene.subject.email]);
    expect(sent[0].text).toContain(REASON);
    expect(sent[0].text).toContain(AFTER_REPORT);
    expect(sent[0].text).toContain("/appeal?token=");
    for (const secret of ["hate", first.id, first.name, second.name])
      expect(sent[0].text).not.toContain(secret);

    sent.length = 0;
    await deliverModerationEmails(context);
    await deliverModerationEmails(context);
    expect(sent.map((email) => email.to).sort()).toEqual(
      [first.email, second.email, banned.email].sort(),
    );
    for (const email of sent) {
      // The same words for a removal, a suspension and a ban.
      expect(email.subject).toBe("Your report was reviewed");
      expect(email.text).toBe(
        "The MyTuums moderation team reviewed your report and took action. Thank you for letting us know.\n\n" +
          "If you disagree, write to contact@mytuums.com. You can also go to court.",
      );
    }
    expect(await db.select().from(moderationEmail)).toEqual([]);
  });

  it("says it was our own initiative when nobody's report was open, even if one arrives before the email", async () => {
    const scene = await people();
    const reporter = await person();
    const file = () =>
      reportContent(db, {
        reporterId: reporter.id,
        targetType,
        targetId: targetOf(scene),
        reason: "spam",
      });
    await file();
    await db.update(report).set({ resolvedAt: new Date(), resolvedOutcome: "dismissed" });
    let down = true;
    const { sent, context } = outbox(() => down);
    await decide(context, scene);
    await file();
    down = false;
    await db.update(moderationEmail).set({ nextAttemptAt: new Date(0) });
    await deliverModerationEmails(context);
    expect(sent.map((email) => email.to)).toEqual([scene.subject.email]);
    expect(sent[0].text).toContain(OWN_INITIATIVE);
  });

  it("retries a reporter's failed email without sending anyone else's again", async () => {
    const scene = await people();
    const [lucky, unlucky] = [await person(), await person()];
    for (const { id } of [lucky, unlucky])
      await reportContent(db, {
        reporterId: id,
        targetType,
        targetId: targetOf(scene),
        reason: "spam",
      });
    let refused = 0;
    const { sent, context } = outbox((email) => email.to === unlucky.email && refused++ === 0);
    await decide(context, scene);
    await deliverModerationEmails(context);
    await db.update(moderationEmail).set({ nextAttemptAt: new Date(0) });
    await deliverModerationEmails(context);
    expect(sent.map((email) => email.to).sort()).toEqual(
      [scene.subject.email, lucky.email, unlucky.email].sort(),
    );
  });

  it("never writes to a reporter whose account was deleted, before the decision or after", async () => {
    const scene = await people();
    const [before, after] = [await person(), await person()];
    for (const { id } of [before, after])
      await reportContent(db, {
        reporterId: id,
        targetType,
        targetId: targetOf(scene),
        reason: "spam",
      });
    await db.delete(user).where(eq(user.id, before.id));
    const { sent, context } = outbox();
    await decide(context, scene);
    await db.delete(user).where(eq(user.id, after.id));
    await deliverModerationEmails(context);
    expect(sent.map((email) => email.to)).toEqual([scene.subject.email]);
  });
});

it("still removes a post its author reported, and tells the author once", async () => {
  const scene = await people();
  await reportContent(db, {
    reporterId: scene.subject.id,
    targetType: "post",
    targetId: scene.postId,
    reason: "spam",
  });
  const { sent, context } = outbox();
  await removePost(context, { postId: scene.postId, ...scene.actor });
  await deliverModerationEmails(context);
  expect(sent.map((email) => [email.to, email.subject])).toEqual([
    [scene.subject.email, "Your post was removed from MyTuums"],
  ]);
});

it("writes to each reporter in their own language", async () => {
  const scene = await people();
  const reporter = await person();
  await db.update(user).set({ localePreference: "fr" }).where(eq(user.id, reporter.id));
  await reportContent(db, {
    reporterId: reporter.id,
    targetType: "post",
    targetId: scene.postId,
    reason: "spam",
  });
  const { sent, context } = outbox();
  await removePost(context, { postId: scene.postId, ...scene.actor });
  await deliverModerationEmails(context);
  expect(sent.find((email) => email.to === reporter.email)?.subject).toBe(
    "Votre signalement a été examiné",
  );
});

describe("a sanction decided from what somebody posted or sent", () => {
  async function sentMessage(senderId: string, recipientId: string) {
    const [conversationId, id] = [randomUUID(), randomUUID()];
    const [userAId, userBId] = [senderId, recipientId].sort();
    await db.insert(conversation).values({ id: conversationId, kind: "direct", userAId, userBId });
    await db.insert(conversationParticipant).values(
      [senderId, recipientId].map((userId) => ({
        conversationId,
        userId,
        membership: "joined" as const,
        status: "active" as const,
      })),
    );
    await db.insert(message).values({ id, conversationId, senderId, body: "reported words" });
    return id;
  }

  it.each([
    { reported: "their post", whose: "post" as const, by: "subject", says: AFTER_REPORT },
    { reported: "their message", whose: "message" as const, by: "subject", says: AFTER_REPORT },
    { reported: "somebody else's post", whose: "post" as const, by: "other", says: OWN_INITIATIVE },
    {
      reported: "a message they received",
      whose: "message" as const,
      by: "other",
      says: OWN_INITIATIVE,
    },
  ])("says '$says' while a report about $reported is open", async ({ whose, by, says }) => {
    const [scene, other] = [await people(), await people()];
    const third = await person();
    const author = by === "subject" ? scene : other;
    const [reporterId, targetId] =
      whose === "post"
        ? [third.id, author.postId]
        : by === "subject"
          ? [other.subject.id, await sentMessage(scene.subject.id, other.subject.id)]
          : [scene.subject.id, await sentMessage(other.subject.id, scene.subject.id)];
    await reportContent(db, { reporterId, targetType: whose, targetId, reason: "harassment" });

    const { sent, context } = outbox();
    await suspendUser(context, { userId: scene.subject.id, durationSeconds: 3600, ...scene.actor });
    await deliverModerationEmails(context);
    // The report stays open, so its reporter hears nothing yet.
    expect(sent.map((email) => email.to)).toEqual([scene.subject.email]);
    expect(sent[0].text).toContain(says);
    const [open] = await db.select({ resolvedAt: report.resolvedAt }).from(report);
    expect(open.resolvedAt).toBeNull();
  });

  it("still says 'after a report' after removing a reported post, until that post is restored", async () => {
    const scene = await people();
    const reporter = await person();
    await reportContent(db, {
      reporterId: reporter.id,
      targetType: "post",
      targetId: scene.postId,
      reason: "harassment",
    });

    const first = outbox();
    await removePost(first.context, { postId: scene.postId, ...scene.actor });
    await suspendUser(first.context, {
      userId: scene.subject.id,
      durationSeconds: 3600,
      ...scene.actor,
    });
    await deliverModerationEmails(first.context);
    const suspensionMail = first.sent.find(
      (email) => email.subject === "Your account was suspended",
    );
    expect(suspensionMail?.text).toContain(AFTER_REPORT);
    expect(first.sent.filter((email) => email.to === reporter.email)).toHaveLength(1);

    const second = outbox();
    await restorePost(second.context, {
      postId: scene.postId,
      actorId: scene.actor.actorId,
      actorRole: scene.actor.actorRole,
    });
    await banUser(second.context, { userId: scene.subject.id, ...scene.actor });
    await deliverModerationEmails(second.context);
    const banMail = second.sent.find((email) => email.subject === "Your account was banned");
    expect(banMail?.text).toContain(OWN_INITIATIVE);
  });
});

it("delivers a notice queued before the report fact was recorded, without guessing it", async () => {
  const scene = await people();
  const { sent, context } = outbox();
  await db.insert(moderationEmail).values({
    id: randomUUID(),
    sourceId: randomUUID(),
    userId: scene.subject.id,
    locale: "en",
    content: { kind: "user_banned", reason: REASON },
  });
  await deliverModerationEmails(context);
  expect(sent[0].text).toContain("This decision was made by a person. It is based on");
});

describe("a post reported again after an edit", () => {
  async function rounds(...texts: string[]) {
    const { postId, actor } = await people();
    const reporter = await person();
    const resolve = () =>
      resolveModerationCase(anonContext, {
        targetType: "post",
        targetId: postId,
        outcome: "dismissed",
        actorId: actor.actorId,
        emailLocale: "en",
      });
    for (const [round, content] of texts.entries()) {
      if (round > 0) await resolve();
      await db.update(post).set({ content }).where(eq(post.id, postId));
      await reportContent(db, {
        reporterId: reporter.id,
        targetType: "post",
        targetId: postId,
        reason: "spam",
      });
    }
    const [stored] = await db
      .select({ text: report.snapshotText, json: report.snapshotJson })
      .from(report)
      .where(and(eq(report.targetId, postId), eq(report.reporterId, reporter.id)));
    const shown = await getModerationCase(
      db,
      { targetType: "post", targetId: postId },
      actor.actorId,
    );
    return { stored, shown: shown.reports[0].snapshotContent };
  }

  it.each([
    { name: "one text", texts: ["A"], shown: "A" },
    { name: "the same text twice", texts: ["A", "A"], shown: "A" },
    { name: "an edited text", texts: ["A", "B"], shown: "[1] A\n\n[2] B" },
    { name: "a return to the first text", texts: ["A", "B", "A"], shown: "[1] A\n\n[2] B" },
    {
      name: "many edits: the first and the latest",
      texts: ["A", "B", "C", "D"],
      shown: "[1] A\n\n[2] D",
    },
    { name: "an emptied text", texts: ["A", "B", ""], shown: "[1] A\n\n[2] B" },
    { name: "text added to an image-only post", texts: ["", "B"], shown: "B" },
  ])("shows $name", async ({ texts, shown }) => {
    expect((await rounds(...texts)).shown).toBe(shown);
  });
});
