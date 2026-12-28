import { and, eq, gt, like, ne, or, sql } from "drizzle-orm";
import {
  emailChangeApprovalEmail,
  emailChangeConfirmationEmail,
  emailChangeTakenEmail,
  type EmailLocale,
} from "@my-tuums/auth/email";
import {
  EMAIL_CHANGE_LINK_MESSAGE,
  EMAIL_CHANGE_TAKEN_MESSAGE,
  EMAIL_CHANGE_UNCHANGED_MESSAGE,
  isLocalePreference,
  isPlaceholderEmail,
} from "@my-tuums/auth/rules";
import { user, verification } from "@my-tuums/db/schema";
import type { ApiServices } from "./context.js";
import { AppError } from "./errors.js";
import { deliverModerationEmails, moderationEmailInsert } from "./moderation-email.js";
import { sha256 } from "./native-auth.js";
import { RATE_LIMITS, rateLimitCapability } from "./rate-limit.js";
import { base64Url } from "./signed-token.js";
import { isUniqueViolation, lockUsers, withTransactionRetry, type PgTx } from "./transactions.js";

/**
 * Changing the account's email address (docs/security.md, "Email address change"):
 *
 *   confirmed address  -> link to the current address -> approve
 *                      -> link to the new address     -> confirm -> changed
 *   placeholder or unconfirmed address
 *                      -> link to the new address     -> confirm -> changed
 *
 * The pending change is one `verification` row per account, holding
 * `<stage>.<token hash>.<new address>`. Better Auth reads that table only under
 * its own prefixes, and its sweep removes this row once expired. No caller ever
 * learns whether another account has the new address: only its inbox does.
 */

type Stage = "approve" | "confirm";

const LINK_SECONDS = 60 * 60;
const clock = sql`date_trunc('milliseconds', clock_timestamp())`;

type EmailChangeServices = Pick<
  ApiServices,
  "db" | "emailSender" | "rateLimiter" | "webOrigin" | "appealToken" | "runInBackground"
>;

interface Caller {
  userId: string;
  locale: EmailLocale;
  requestId: string;
}

const pendingOf = (userId: string) => eq(verification.identifier, `email-change:${userId}`);

/** The stage is part of what is hashed, so one step's link never passes for the other's. */
async function valuePrefix(stage: Stage, token: string): Promise<string> {
  return `${stage}.${base64Url(await sha256(`email-change-${stage}:${token}`))}.`;
}

const isConfirmed = (account: { email: string; emailVerified: boolean }) =>
  account.emailVerified && !isPlaceholderEmail(account.email);

/** Locks the account first, so its changes run one after the other, then reads its address. */
async function lockAccount(tx: PgTx, userId: string) {
  const [locked] = (await lockUsers(tx, [userId])).rows;
  const [account] = await tx
    .select({ email: user.email, emailVerified: user.emailVerified })
    .from(user)
    .where(eq(user.id, userId));
  if (!locked || locked.deactivated || !account) throw new AppError("UNAUTHORIZED");
  return { ...account, confirmed: isConfirmed(account) };
}

/** Replaces whatever change was pending. Only the token's hash is stored. */
async function storePending(tx: PgTx, userId: string, stage: Stage, email: string) {
  const token = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  await tx.delete(verification).where(pendingOf(userId));
  const [{ expiresAt }] = await tx
    .insert(verification)
    .values({
      id: crypto.randomUUID(),
      identifier: `email-change:${userId}`,
      value: `${await valuePrefix(stage, token)}${email}`,
      expiresAt: sql`${clock} + make_interval(secs => ${LINK_SECONDS})`,
    })
    .returning({ expiresAt: verification.expiresAt });
  return { token, expiresAt };
}

/** The new address a link stands for. A refusal leaves the pending change as it is. */
async function readPending(tx: Pick<PgTx, "select">, userId: string, stage: Stage, token: string) {
  const [pending] = await tx
    .select({ value: verification.value })
    .from(verification)
    .where(and(pendingOf(userId), gt(verification.expiresAt, clock)));
  const prefix = await valuePrefix(stage, token);
  if (!pending?.value.startsWith(prefix)) {
    throw new AppError("BAD_REQUEST", { message: EMAIL_CHANGE_LINK_MESSAGE });
  }
  return pending.value.slice(prefix.length);
}

/** Runs after the answer, so neither its timing nor a failed send tells the caller anything. */
async function afterAnswer<Result>(
  { runInBackground }: EmailChangeServices,
  requestId: string,
  work: () => Promise<Result>,
): Promise<void> {
  const done = work().catch(() => console.error({ event: "email_change_email_failed", requestId }));
  if (runInBackground) runInBackground(done);
  else await done;
}

const linkTo = (webOrigin: string, stage: Stage, token: string) => {
  const url = new URL("/settings/email", webOrigin);
  if (stage === "approve") url.searchParams.set("step", stage);
  url.searchParams.set("token", token);
  return url.href;
};

/**
 * Spends one of the caller's links to the new address, or refuses. It counts only
 * this account's own requests, so the refusal tells nothing about another account.
 */
const spendLinkTo = (services: EmailChangeServices, userId: string, email: string) =>
  rateLimitCapability(services, RATE_LIMITS.emailChangeTarget, `user:${userId}:email:${email}`);

/** Mails the link to the new address, or a notice without one when another account has it. */
async function mailNewAddress(
  { db, emailSender, rateLimiter, webOrigin }: EmailChangeServices,
  { userId, locale }: Caller,
  { email, token }: { email: string; token: string },
): Promise<void> {
  const policy = RATE_LIMITS.emailChangeRecipient;
  const budget = await rateLimiter.consume(`${policy.name}:email:${email}`, policy);
  if (!budget.allowed) return;
  const [holder] = await db
    .select({ localePreference: user.localePreference })
    .from(user)
    .where(and(eq(user.email, email), ne(user.id, userId)));
  const content = holder
    ? await emailChangeTakenEmail(
        webOrigin,
        isLocalePreference(holder.localePreference) ? holder.localePreference : locale,
      )
    : await emailChangeConfirmationEmail(webOrigin, linkTo(webOrigin, "confirm", token), locale);
  await emailSender.send({ to: email, ...content });
}

/** Step 1, or the only request when the account has no confirmed address to approve from. */
export async function requestEmailChange(
  services: EmailChangeServices,
  caller: Caller,
  email: string,
): Promise<{ step: "approve_current" | "confirm_new"; expiresAt: Date }> {
  const [before] = await services.db
    .select({ email: user.email, emailVerified: user.emailVerified })
    .from(user)
    .where(eq(user.id, caller.userId));
  if (before && !isConfirmed(before)) await spendLinkTo(services, caller.userId, email);
  const { current, token, expiresAt } = await withTransactionRetry(() =>
    services.db.transaction(async (tx) => {
      const account = await lockAccount(tx, caller.userId);
      // Asking for the current address again is how an unconfirmed one gets confirmed.
      if (account.confirmed && account.email === email) {
        throw new AppError("BAD_REQUEST", { message: EMAIL_CHANGE_UNCHANGED_MESSAGE });
      }
      const stage = account.confirmed ? "approve" : "confirm";
      const stored = await storePending(tx, caller.userId, stage, email);
      return { ...stored, current: account.confirmed ? account.email : null };
    }),
  );
  await afterAnswer(services, caller.requestId, async () => {
    if (current === null) return mailNewAddress(services, caller, { email, token });
    const url = linkTo(services.webOrigin, "approve", token);
    const content = await emailChangeApprovalEmail(services.webOrigin, url, caller.locale);
    return services.emailSender.send({ to: current, ...content });
  });
  return { step: current === null ? "confirm_new" : "approve_current", expiresAt };
}

/** The address an approval link would change to, for its owner to see first. Changes nothing. */
export async function readEmailChangeApproval(
  { db }: Pick<EmailChangeServices, "db">,
  userId: string,
  approvalToken: string,
): Promise<{ email: string }> {
  return { email: await readPending(db, userId, "approve", approvalToken) };
}

/** The current address agreed: the change now waits for the new one. */
export async function approveEmailChange(
  services: EmailChangeServices,
  caller: Caller,
  approvalToken: string,
): Promise<{ expiresAt: Date }> {
  const target = await readEmailChangeApproval(services, caller.userId, approvalToken);
  await spendLinkTo(services, caller.userId, target.email);
  const { email, token, expiresAt } = await withTransactionRetry(() =>
    services.db.transaction(async (tx) => {
      await lockAccount(tx, caller.userId);
      const wanted = await readPending(tx, caller.userId, "approve", approvalToken);
      return { ...(await storePending(tx, caller.userId, "confirm", wanted)), email: wanted };
    }),
  );
  await afterAnswer(services, caller.requestId, () =>
    mailNewAddress(services, caller, { email, token }),
  );
  return { expiresAt };
}

/**
 * The new address answered: the change happens. The old address hears of it when
 * it was confirmed (an unconfirmed one may be a stranger's), through the outbox,
 * so an email outage cannot hide a change its owner did not make.
 */
export async function confirmEmailChange(
  services: EmailChangeServices,
  caller: Caller,
  token: string,
): Promise<{ email: string }> {
  const { email, noticeId } = await withTransactionRetry(() =>
    services.db.transaction(async (tx) => {
      const old = await lockAccount(tx, caller.userId);
      const wanted = await readPending(tx, caller.userId, "confirm", token);
      await tx
        .update(user)
        .set({ email: wanted, emailVerified: true })
        .where(eq(user.id, caller.userId));
      // A password-reset link already in the old inbox must not outlive the change.
      await tx
        .delete(verification)
        .where(
          or(
            pendingOf(caller.userId),
            and(
              eq(verification.value, caller.userId),
              like(verification.identifier, "reset-password:%"),
            ),
          ),
        );
      if (!old.confirmed || old.email === wanted) return { email: wanted, noticeId: null };
      const sourceId = `email-change:${crypto.randomUUID()}`;
      await moderationEmailInsert(tx, {
        sourceId,
        recipientIds: [caller.userId],
        content: { kind: "email_changed", to: old.email, at: Date.now() },
        fallbackLocale: caller.locale,
      });
      return { email: wanted, noticeId: sourceId };
    }),
  ).catch((error: Error) => {
    // `user.email` is unique: whoever confirmed the address first has it.
    if (isUniqueViolation(error)) {
      throw new AppError("CONFLICT", { message: EMAIL_CHANGE_TAKEN_MESSAGE });
    }
    throw error;
  });
  if (noticeId !== null) {
    await afterAnswer(services, caller.requestId, () =>
      deliverModerationEmails({ ...services, requestId: caller.requestId }, noticeId),
    );
  }
  return { email };
}
