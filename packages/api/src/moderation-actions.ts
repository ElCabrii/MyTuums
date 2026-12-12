import { localeFromRequest, type EmailLocale } from "@my-tuums/auth";
import type { PgDatabase } from "@my-tuums/db";
import type { AppealTokenSigner } from "./appeal-token.js";
import type { EmailSender } from "./context.js";
import { AppError } from "./errors.js";
import { roleAtLeast, roleRank, type UserRole } from "./roles.js";
import { deliverModerationEmails } from "./moderation-email.js";
import { moderatePost, refuseIfAuthorDeleted } from "./moderation-post.js";
import { moderateUser } from "./moderation-user.js";

export type ModerationContext = {
  db: PgDatabase;
  emailSender: EmailSender;
  webOrigin: string;
  appealToken: AppealTokenSigner;
  requestId: string;
  headers?: Headers;
};

export type PendingEmail = { sourceId: string; userId: string };

/** D1's effect helpers take the database; Postgres callers pass the context. */
type EffectSource = ModerationContext | PgDatabase;

function dbOf(source: EffectSource): PgDatabase {
  return "db" in source ? source.db : source;
}

function localeOf(source: EffectSource): EmailLocale {
  return "db" in source ? locale(source) : "en";
}

function locale(context: ModerationContext, explicit?: EmailLocale): EmailLocale {
  return explicit ?? localeFromRequest(context.headers ?? new Headers());
}

async function sendPending(context: ModerationContext, pending: PendingEmail[]) {
  for (const notice of pending) {
    await deliverModerationEmails(context, notice.sourceId);
  }
}

export async function removePostEffect(
  source: EffectSource,
  args: { postId: string; actorId: string; actorRole: string; reason: string },
  closeAppeals = false,
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderatePost(dbOf(source), {
    ...args,
    operation: "remove",
    actorGate: "moderator",
    closeAppeals,
    emailLocale: localeOf(source),
  });
  return { pending: [{ sourceId: result.actionId, userId: result.authorId }] };
}

export async function suspendUserEffect(
  source: EffectSource,
  args: {
    userId: string;
    actorId: string;
    actorRole: string;
    reason: string;
    durationSeconds: number;
  },
  closeAppeals = false,
) {
  const result = await moderateUser(dbOf(source), {
    ...args,
    operation: "suspend",
    actorGate: "moderator",
    closeAppeals,
    emailLocale: localeOf(source),
  });
  if (!result.banExpires) {
    throw new Error("Failed to set the suspension expiry.");
  }
  return {
    banExpires: result.banExpires,
    pending: [{ sourceId: result.actionId, userId: args.userId }],
  };
}

export async function banUserEffect(
  source: EffectSource,
  args: { userId: string; actorId: string; actorRole: string; reason: string },
  closeAppeals = false,
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderateUser(dbOf(source), {
    ...args,
    operation: "ban",
    actorGate: "staff",
    closeAppeals,
    emailLocale: localeOf(source),
  });
  return { pending: [{ sourceId: result.actionId, userId: args.userId }] };
}

export async function setRoleEffect(
  source: EffectSource,
  args: { userId: string; actorId: string; actorRole: string; role: UserRole },
  closeAppeals = false,
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderateUser(dbOf(source), {
    ...args,
    operation: "role",
    actorGate: "staff",
    closeAppeals,
    emailLocale: localeOf(source),
  });
  return { pending: [{ sourceId: result.actionId, userId: args.userId }] };
}

export async function restoreRoleEffect(
  source: EffectSource,
  args: {
    userId: string;
    actorId: string;
    actorRole: string;
    grantedRole: string;
    oldRole: string;
  },
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderateUser(dbOf(source), {
    ...args,
    operation: "restoreRole",
    emailLocale: localeOf(source),
  });
  return { pending: result.changed ? [{ sourceId: result.actionId, userId: args.userId }] : [] };
}

export async function restorePostEffect(
  source: EffectSource,
  args: { postId: string; actorId: string; actorRole: string; note?: string },
  closeAppeals = false,
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderatePost(dbOf(source), {
    ...args,
    operation: "restore",
    actorGate: "moderator",
    closeAppeals,
    emailLocale: localeOf(source),
  });
  return {
    pending: result.changed ? [{ sourceId: result.actionId, userId: result.authorId }] : [],
  };
}

export async function unbanEffect(
  source: EffectSource,
  args: {
    userId: string;
    actorId: string;
    actorRole: string;
    note?: string;
    tolerateNotBanned?: boolean;
  },
  closeAppeals = false,
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderateUser(dbOf(source), {
    ...args,
    operation: "unban",
    actorGate: "staff",
    closeAppeals,
    emailLocale: localeOf(source),
  });
  return { pending: result.changed ? [{ sourceId: result.actionId, userId: args.userId }] : [] };
}

export async function removePost(
  context: ModerationContext,
  args: { postId: string; actorId: string; actorRole: string; reason: string },
) {
  await refuseIfAuthorDeleted(context.db, args.postId);
  const { pending } = await removePostEffect(context, args, true);
  await sendPending(context, pending);
}

export async function restorePost(
  context: ModerationContext,
  args: { postId: string; actorId: string; actorRole: string; note?: string },
) {
  await refuseIfAuthorDeleted(context.db, args.postId);
  const { pending } = await restorePostEffect(context, args, true);
  await sendPending(context, pending);
}

export async function suspendUser(
  context: ModerationContext,
  args: {
    userId: string;
    actorId: string;
    actorRole: string;
    reason: string;
    durationSeconds: number;
  },
): Promise<Date> {
  const result = await suspendUserEffect(context, args, true);
  await sendPending(context, result.pending);
  return result.banExpires;
}

export async function banUser(
  context: ModerationContext,
  args: { userId: string; actorId: string; actorRole: string; reason: string },
) {
  const { pending } = await banUserEffect(context, args, true);
  await sendPending(context, pending);
}

export async function unbanUser(
  context: ModerationContext,
  args: { userId: string; actorId: string; actorRole: string; note?: string },
) {
  const { pending } = await unbanEffect(context, args, true);
  await sendPending(context, pending);
}

export async function setRole(
  context: ModerationContext,
  args: { userId: string; actorId: string; actorRole: string; role: UserRole },
) {
  // Granting staff or admin stays admin-only, refused before any database work.
  if (roleRank(args.role) >= roleRank("staff") && !roleAtLeast(args.actorRole, "admin")) {
    throw new AppError("FORBIDDEN");
  }
  const { pending } = await setRoleEffect(context, args, true);
  await sendPending(context, pending);
}

/** The same emailed appeal capability link, signed with this deployment's key. */
export async function makeAppealUrl(
  context: Pick<ModerationContext, "appealToken" | "webOrigin">,
  actionId: string,
  userId: string,
): Promise<string> {
  const token = await context.appealToken.sign({
    purpose: "appeal",
    actionId,
    userId,
    nonce: crypto.randomUUID(),
    iat: Math.floor(Date.now() / 1000),
  });
  return `${context.webOrigin}/appeal?token=${token}`;
}
