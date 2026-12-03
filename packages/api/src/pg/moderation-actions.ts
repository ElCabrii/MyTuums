import { localeFromRequest, type EmailLocale } from "@my-tuums/auth";
import type { PgDatabase } from "@my-tuums/db/pg";
import type { AppealTokenSigner } from "../appeal-token.js";
import type { EmailSender } from "../context.js";
import type { UserRole } from "../roles.js";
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

function locale(context: ModerationContext, explicit?: EmailLocale): EmailLocale {
  return explicit ?? localeFromRequest(context.headers ?? new Headers());
}

async function sendPending(context: ModerationContext, pending: PendingEmail[]) {
  for (const notice of pending) {
    await deliverModerationEmails(context, notice.sourceId);
  }
}

export async function removePostEffect(
  context: ModerationContext,
  args: { postId: string; actorId: string; actorRole: string; reason: string },
  closeAppeals = false,
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderatePost(context.db, {
    ...args,
    operation: "remove",
    actorGate: "moderator",
    closeAppeals,
    emailLocale: locale(context),
  });
  return { pending: [{ sourceId: result.actionId, userId: result.authorId }] };
}

export async function suspendUserEffect(
  context: ModerationContext,
  args: {
    userId: string;
    actorId: string;
    actorRole: string;
    reason: string;
    durationSeconds: number;
  },
  closeAppeals = false,
) {
  const result = await moderateUser(context.db, {
    ...args,
    operation: "suspend",
    actorGate: "moderator",
    closeAppeals,
    emailLocale: locale(context),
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
  context: ModerationContext,
  args: { userId: string; actorId: string; actorRole: string; reason: string },
  closeAppeals = false,
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderateUser(context.db, {
    ...args,
    operation: "ban",
    actorGate: "staff",
    closeAppeals,
    emailLocale: locale(context),
  });
  return { pending: [{ sourceId: result.actionId, userId: args.userId }] };
}

export async function setRoleEffect(
  context: ModerationContext,
  args: { userId: string; actorId: string; actorRole: string; role: UserRole },
  closeAppeals = false,
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderateUser(context.db, {
    ...args,
    operation: "role",
    actorGate: "staff",
    closeAppeals,
    emailLocale: locale(context),
  });
  return { pending: [{ sourceId: result.actionId, userId: args.userId }] };
}

export async function restoreRoleEffect(
  context: ModerationContext,
  args: {
    userId: string;
    actorId: string;
    actorRole: string;
    grantedRole: string;
    oldRole: string;
  },
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderateUser(context.db, {
    ...args,
    operation: "restoreRole",
    emailLocale: locale(context),
  });
  return { pending: result.changed ? [{ sourceId: result.actionId, userId: args.userId }] : [] };
}

export async function restorePostEffect(
  context: ModerationContext,
  args: { postId: string; actorId: string; actorRole: string; note?: string },
  closeAppeals = false,
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderatePost(context.db, {
    ...args,
    operation: "restore",
    actorGate: "moderator",
    closeAppeals,
    emailLocale: locale(context),
  });
  return {
    pending: result.changed ? [{ sourceId: result.actionId, userId: result.authorId }] : [],
  };
}

export async function unbanEffect(
  context: ModerationContext,
  args: {
    userId: string;
    actorId: string;
    actorRole: string;
    note?: string;
    tolerateNotBanned?: boolean;
  },
  closeAppeals = false,
): Promise<{ pending: PendingEmail[] }> {
  const result = await moderateUser(context.db, {
    ...args,
    operation: "unban",
    actorGate: "staff",
    closeAppeals,
    emailLocale: locale(context),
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
  const { pending } = await setRoleEffect(context, args, true);
  await sendPending(context, pending);
}
