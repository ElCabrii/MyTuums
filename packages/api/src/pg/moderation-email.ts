import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { EmailDeliveryError, type EmailLocale } from "@my-tuums/auth/email";
import type { PgDatabase } from "@my-tuums/db/pg";
import { moderationEmail, user } from "@my-tuums/db/pg/schema";
import type { AppealTokenSigner } from "../appeal-token.js";
import type { EmailSender } from "../context.js";
import { moderationEmailContent, renderModerationEmail } from "../moderation-email-content.js";
import type { PgTx } from "./transactions.js";

const clock = sql`date_trunc('milliseconds', clock_timestamp())`;
const leaseExpired = or(
  isNull(moderationEmail.leaseUntil),
  sql`${moderationEmail.leaseUntil} <= ${clock}`,
);
const due = and(
  isNull(moderationEmail.failedAt),
  sql`${moderationEmail.nextAttemptAt} <= ${clock}`,
  sql`${moderationEmail.expiresAt} > ${clock}`,
  sql`${moderationEmail.attempts} < 6`,
  leaseExpired,
  sql`not exists (select 1 from moderation_email earlier
    where earlier.user_id = moderation_email.user_id
      and earlier.sequence < moderation_email.sequence
      and earlier.failed_at is null and earlier.expires_at > ${clock})`,
);

/** Insert one durable notice per recipient inside the action's transaction. */
export async function moderationEmailInsert(
  tx: Pick<PgTx, "execute">,
  notice: {
    sourceId: string;
    recipientIds: string[];
    content: object;
    fallbackLocale: EmailLocale;
  },
) {
  if (notice.recipientIds.length === 0) return;
  await tx.execute(sql`
    insert into moderation_email
      (id, source_id, user_id, locale, content, attempts, next_attempt_at,
       lease_id, lease_until, failed_at, created_at, expires_at)
    select gen_random_uuid()::text, ${notice.sourceId}, u.id,
      case when u.locale_preference in ('en', 'fr') then u.locale_preference
        else ${notice.fallbackLocale} end,
      ${JSON.stringify(notice.content)}::jsonb, 0, ${clock}, null, null, null,
      ${clock}, ${clock} + interval '1 day'
    from "user" u where u.id = any(${sql.param(notice.recipientIds)})`);
}

type DeliveryContext = {
  db: PgDatabase;
  emailSender: EmailSender;
  webOrigin: string;
  appealToken: AppealTokenSigner;
  requestId: string;
};

/** Claim due notices, send outside any transaction, and acknowledge once. */
export async function deliverModerationEmails(context: DeliveryContext, sourceId?: string) {
  const { db } = context;
  const result = { sent: 0, retry: 0, failed: 0 };
  try {
    const candidates = await db
      .select({ id: moderationEmail.id })
      .from(moderationEmail)
      .where(and(due, sourceId === undefined ? undefined : eq(moderationEmail.sourceId, sourceId)))
      .orderBy(asc(moderationEmail.nextAttemptAt), asc(moderationEmail.sequence))
      .limit(25);
    for (const candidate of candidates) {
      const leaseId = crypto.randomUUID();
      const [notice] = await db
        .update(moderationEmail)
        .set({
          leaseId,
          leaseUntil: sql`${clock} + interval '2 minutes'`,
          attempts: sql`${moderationEmail.attempts} + 1`,
        })
        .where(and(eq(moderationEmail.id, candidate.id), due))
        .returning();
      if (!notice) continue;
      const owned = and(eq(moderationEmail.id, notice.id), eq(moderationEmail.leaseId, leaseId));
      const [recipient] = await db
        .select({ email: user.email })
        .from(user)
        .where(eq(user.id, notice.userId));
      if (!recipient) continue;
      let sent = false;
      let retry = false;
      try {
        const content = moderationEmailContent.parse(notice.content);
        const email = await renderModerationEmail(content, {
          webOrigin: context.webOrigin,
          locale: notice.locale,
          async appealUrl() {
            const token = await context.appealToken.sign({
              purpose: "appeal",
              actionId: notice.sourceId,
              userId: notice.userId,
              nonce: notice.id,
              iat: Math.floor(notice.createdAt.getTime() / 1000),
            });
            return `${context.webOrigin}/appeal?token=${token}`;
          },
        });
        await context.emailSender.send({ to: recipient.email, ...email });
        sent = true;
      } catch (error) {
        retry = error instanceof EmailDeliveryError && error.retryable && notice.attempts < 6;
      }
      if (sent) {
        await db.delete(moderationEmail).where(owned);
        result.sent += 1;
      } else {
        await db
          .update(moderationEmail)
          .set({
            leaseId: null,
            leaseUntil: null,
            nextAttemptAt: sql`${clock} + ${60_000 * 2 ** (notice.attempts - 1)} * interval '1 millisecond'`,
            failedAt: retry ? null : clock,
          })
          .where(owned);
        if (retry) result.retry += 1;
        else result.failed += 1;
        console.error({ event: "moderation_email_failed", requestId: context.requestId });
      }
    }
  } catch {
    console.error({ event: "moderation_email_failed", requestId: context.requestId });
  }
  return result;
}

/** Bound retention and retire repeated interrupted attempts. */
export async function cleanupModerationEmails(db: PgDatabase) {
  const removed = await db
    .delete(moderationEmail)
    .where(
      sql`${moderationEmail.id} in (
        select id from moderation_email
        where ${moderationEmail.expiresAt} <= ${clock}
        limit 100)`,
    )
    .returning({ id: moderationEmail.id });
  const failed = await db
    .update(moderationEmail)
    .set({ failedAt: clock, leaseId: null, leaseUntil: null })
    .where(
      and(
        isNull(moderationEmail.failedAt),
        sql`${moderationEmail.attempts} >= 6`,
        leaseExpired,
        sql`${moderationEmail.id} in (
          select id from moderation_email
          where ${moderationEmail.attempts} >= 6 and ${moderationEmail.failedAt} is null
            and ${leaseExpired}
          limit 100)`,
      ),
    )
    .returning({ id: moderationEmail.id });
  return { removed: removed.length, failed: failed.length };
}
