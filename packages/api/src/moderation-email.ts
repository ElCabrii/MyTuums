import { and, asc, eq, getTableColumns, isNull, or, sql, type SQL } from "drizzle-orm";
import { EmailDeliveryError, type EmailLocale } from "@my-tuums/auth/email";
import type { PgDatabase } from "@my-tuums/db";
import { moderationEmail, user } from "@my-tuums/db/schema";
import type { AppealTokenSigner } from "./appeal-token.js";
import type { EmailSender } from "./context.js";
import { moderationEmailContent, renderModerationEmail } from "./moderation-email-content.js";
import type { PgTx } from "./transactions.js";

const clock = sql`date_trunc('milliseconds', clock_timestamp())`;
/**
 * Delivery attempts before a notice is given up on. The delay after attempt n is
 * 2^(n-1) minutes, so attempts happen at about 0, 1, 3, 7, 15, 31, 63, 127, 255,
 * 511, 1023 and 2047 minutes: twelve ride out an outage of roughly a day. Each
 * row's `expires_at` stays the hard bound (one day for moderation notices); a
 * non-retryable error fails the row at once. The same number retires a row whose
 * worker died mid-send that many times.
 */
const MAX_ATTEMPTS = 12;
const leaseExpired = or(
  isNull(moderationEmail.leaseUntil),
  sql`${moderationEmail.leaseUntil} <= ${clock}`,
);
const due = and(
  isNull(moderationEmail.failedAt),
  sql`${moderationEmail.nextAttemptAt} <= ${clock}`,
  sql`${moderationEmail.expiresAt} > ${clock}`,
  sql`${moderationEmail.attempts} < ${MAX_ATTEMPTS}`,
  leaseExpired,
  // One person's notices go out in order. A reporter's `case_resolved` has no place
  // in that order: a sanction notice, with its appeal link, must not wait for it.
  sql`not exists (select 1 from moderation_email earlier
    where earlier.user_id = moderation_email.user_id
      and earlier.sequence < moderation_email.sequence
      and earlier.content ->> 'kind' <> 'case_resolved'
      and earlier.failed_at is null and earlier.expires_at > ${clock})`,
);

/** The outbox insert, one row per account `u` that `recipients` selects. */
export function moderationEmailRows(notice: {
  sourceId: string;
  content: SQL;
  fallbackLocale: EmailLocale;
  recipients: SQL;
}) {
  return sql`
    insert into moderation_email
      (id, source_id, user_id, locale, content, attempts, next_attempt_at,
       lease_id, lease_until, failed_at, created_at, expires_at)
    select gen_random_uuid()::text, ${notice.sourceId}, u.id,
      case when u.locale_preference in ('en', 'fr') then u.locale_preference
        else ${notice.fallbackLocale} end,
      ${notice.content}, 0, ${clock}, null, null, null,
      ${clock}, ${clock} + interval '1 day'
    from "user" u where ${notice.recipients}`;
}

/**
 * Tells everyone whose open report a decision just closed that action was taken. It follows
 * a `reports` CTE returning `reporter_id`. The note stays null: the reason is about somebody
 * else. The decision's own subject already gets its notice, and the outbox holds one row per
 * person and decision, so an author who reported their own post is left out.
 */
export function reporterEmailRows(notice: {
  sourceId: string;
  subjectId: string;
  fallbackLocale: EmailLocale;
}) {
  return moderationEmailRows({
    sourceId: notice.sourceId,
    fallbackLocale: notice.fallbackLocale,
    content: sql`jsonb_build_object('kind', 'case_resolved', 'outcome', 'actioned', 'note', null)`,
    recipients: sql`u.id in (select reporter_id from reports) and u.id <> ${notice.subjectId}`,
  });
}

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
  await tx.execute(
    moderationEmailRows({
      sourceId: notice.sourceId,
      content: sql`${JSON.stringify(notice.content)}::jsonb`,
      fallbackLocale: notice.fallbackLocale,
      recipients: sql`u.id = any(${sql.param(notice.recipientIds)})`,
    }),
  );
}

type DeliveryContext = {
  db: PgDatabase;
  emailSender: EmailSender;
  webOrigin: string;
  appealToken: AppealTokenSigner;
  requestId: string;
};

/**
 * Claim due notices, send outside any transaction, and acknowledge once. With a `sourceId`
 * someone is waiting on that decision's request, so its reporters are left to the Cron pass.
 */
export async function deliverModerationEmails(context: DeliveryContext, sourceId?: string) {
  const { db } = context;
  const result = { sent: 0, retry: 0, failed: 0 };
  try {
    const candidates = await db
      .select({ id: moderationEmail.id })
      .from(moderationEmail)
      .where(
        and(
          due,
          sourceId === undefined
            ? undefined
            : and(
                eq(moderationEmail.sourceId, sourceId),
                sql`${moderationEmail.content} ->> 'kind' <> 'case_resolved'`,
              ),
        ),
      )
      // Reporters' notices take what the others leave of the pass. They still get their
      // turn: sanctions are normally sent at once and only retry here, with a growing
      // delay, and a deletion reminder is queued once per account.
      .orderBy(
        sql`${moderationEmail.content} ->> 'kind' = 'case_resolved'`,
        asc(moderationEmail.nextAttemptAt),
        asc(moderationEmail.sequence),
      )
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
        .from(user)
        .where(and(eq(moderationEmail.id, candidate.id), eq(user.id, moderationEmail.userId), due))
        .returning({ ...getTableColumns(moderationEmail), email: user.email });
      if (!notice) continue;
      const owned = and(eq(moderationEmail.id, notice.id), eq(moderationEmail.leaseId, leaseId));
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
        // An address change is told to the old address, on every retry too.
        const to = content.kind === "email_changed" ? content.to : notice.email;
        await context.emailSender.send({ to, ...email });
        sent = true;
      } catch (error) {
        retry =
          error instanceof EmailDeliveryError && error.retryable && notice.attempts < MAX_ATTEMPTS;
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
        sql`${moderationEmail.attempts} >= ${MAX_ATTEMPTS}`,
        leaseExpired,
        sql`${moderationEmail.id} in (
          select id from moderation_email
          where ${moderationEmail.attempts} >= ${MAX_ATTEMPTS} and ${moderationEmail.failedAt} is null
            and ${leaseExpired}
          limit 100)`,
      ),
    )
    .returning({ id: moderationEmail.id });
  return { removed: removed.length, failed: failed.length };
}
