import { ORPCError } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { conversation, conversationParticipant } from "@my-tuums/db/pg/schema";
import { GROUP_MEMBER_LIMIT } from "../constants.js";
import { blockedMember, eligibleAccount, invitationBudget } from "./message-shared.js";
import { lockUsers, withTransactionRetry, type PgTx } from "./transactions.js";

/**
 * The Postgres port of `../message-groups.ts`: create, invite, join, rename,
 * leave and remove. Every decision locks the inviter/actor users by ID, then
 * the conversation row, and checks once under those locks — so the tenth
 * member is the tenth, an invite cannot outlive its inviter's membership, and
 * two accepts count once.
 */

const statementNow = sql`date_trunc('milliseconds', clock_timestamp())`;

export interface CreateGroupArgs {
  creatorId: string;
  name: string;
  recipientIds: string[];
  conversationId?: string;
}

export async function createGroup(db: PgDatabase, args: CreateGroupArgs) {
  const ids = [...new Set(args.recipientIds)];
  if (ids.includes(args.creatorId)) throw new ORPCError("BAD_REQUEST");
  if (ids.length === 0 || ids.length > GROUP_MEMBER_LIMIT - 1) {
    throw new ORPCError("BAD_REQUEST");
  }
  const id = args.conversationId ?? crypto.randomUUID();

  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      await lockUsers(tx, [args.creatorId, ...ids]);
      const checked = await tx.execute<{
        creator_eligible: boolean;
        budget_ok: boolean;
        recipients: number;
      }>(sql`
        select
          ${eligibleAccount(args.creatorId)} as creator_eligible,
          ${invitationBudget(args.creatorId, ids.length)} as budget_ok,
          (select count(*) from "user" where id = any(${sql.param(ids)})) as recipients`);
      const row = checked.rows[0];
      if (!row?.creator_eligible || row.recipients !== ids.length || !row.budget_ok) {
        throw new ORPCError("BAD_REQUEST", {
          message: "Cannot create this group. Check the recipients or try again later.",
        });
      }

      await tx.insert(conversation).values({
        id,
        kind: "group",
        name: args.name,
        createdAt: statementNow,
        lastMessageAt: statementNow,
      });
      await tx.insert(conversationParticipant).values([
        {
          conversationId: id,
          userId: args.creatorId,
          status: "active",
          membership: "joined",
          createdAt: statementNow,
        },
        ...ids.map((userId) => ({
          conversationId: id,
          userId,
          status: "pending" as const,
          membership: "invited" as const,
          invitedBy: args.creatorId,
          invitedAt: statementNow,
          createdAt: statementNow,
        })),
      ]);
      return { conversationId: id };
    }),
  );
}

/** Lock the group row and prove the actor is still a joined member. */
async function lockGroupConversation(
  tx: PgTx,
  conversationId: string,
  actorId: string,
): Promise<boolean> {
  const result = await tx.execute<{ id: string }>(sql`
    select c.id from conversation c
    inner join conversation_participant p
      on p.conversation_id = c.id and p.user_id = ${actorId} and p.membership = 'joined'
    where c.id = ${conversationId} and c.kind = 'group'
      and ${eligibleAccount(actorId)}
    for no key update of c`);
  return result.rows.length > 0;
}

export async function inviteToGroup(
  db: PgDatabase,
  args: { conversationId: string; actorId: string; userId: string },
) {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      await lockUsers(tx, [args.actorId, args.userId]);
      if (!(await lockGroupConversation(tx, args.conversationId, args.actorId))) {
        throw new ORPCError("NOT_FOUND");
      }

      const [existing] = await tx
        .select({ membership: conversationParticipant.membership })
        .from(conversationParticipant)
        .where(
          and(
            eq(conversationParticipant.conversationId, args.conversationId),
            eq(conversationParticipant.userId, args.userId),
          ),
        );
      if (existing?.membership === "invited" || existing?.membership === "joined") {
        return { conversationId: args.conversationId };
      }

      const checked = await tx.execute<{
        target_exists: boolean;
        budget_ok: boolean;
        room: boolean;
        clear: boolean;
      }>(sql`
        select
          exists (select 1 from "user" where "user".id = ${args.userId}) as target_exists,
          ${invitationBudget(args.actorId, 1)} as budget_ok,
          (select count(*) from conversation_participant
            where conversation_id = ${args.conversationId} and membership = 'joined')
            < ${GROUP_MEMBER_LIMIT} as room,
          not exists (select 1 from conversation_participant
            where conversation_id = ${args.conversationId} and user_id = ${args.userId}
              and (membership in ('joined', 'invited')
                or departed_at > clock_timestamp() - interval '1 day')) as clear`);
      const row = checked.rows[0];
      if (!row?.target_exists || !row.budget_ok || !row.room || !row.clear) {
        throw new ORPCError("TOO_MANY_REQUESTS", {
          message:
            "This invitation is unavailable. The group may be full; otherwise try again later.",
        });
      }

      await tx
        .insert(conversationParticipant)
        .values({
          conversationId: args.conversationId,
          userId: args.userId,
          status: "pending",
          membership: "invited",
          invitedBy: args.actorId,
          invitedAt: statementNow,
          createdAt: statementNow,
        })
        .onConflictDoUpdate({
          target: [conversationParticipant.conversationId, conversationParticipant.userId],
          set: {
            status: "pending",
            membership: "invited",
            invitedBy: args.actorId,
            invitedAt: statementNow,
            departedAt: null,
          },
        });
      return { conversationId: args.conversationId };
    }),
  );
}

export async function joinGroup(
  db: PgDatabase,
  args: { conversationId: string; userId: string; confirmBlocked?: boolean },
) {
  const confirmBlocked = args.confirmBlocked ?? false;
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      await lockUsers(tx, [args.userId]);
      const locked = await tx.execute<{ id: string }>(sql`
        select id from conversation
        where id = ${args.conversationId} and kind = 'group'
        for no key update`);
      if (!locked.rows[0]) {
        throw new ORPCError("CONFLICT", {
          message: "This invitation is no longer available or the group is full.",
        });
      }

      const checked = await tx.execute<{
        membership: string | null;
        blocked: boolean;
        eligible: boolean;
        room: boolean;
      }>(sql`
        select
          (select membership from conversation_participant
            where conversation_id = ${args.conversationId} and user_id = ${args.userId}
            limit 1) as membership,
          ${blockedMember(args.conversationId, args.userId)} as blocked,
          ${eligibleAccount(args.userId)} as eligible,
          (select count(*) from conversation_participant
            where conversation_id = ${args.conversationId} and membership = 'joined')
            between 1 and ${GROUP_MEMBER_LIMIT - 1} as room`);
      const row = checked.rows[0];

      const canJoin =
        row?.membership === "invited" &&
        row.eligible === true &&
        row.room === true &&
        (confirmBlocked || row.blocked !== true);
      if (canJoin) {
        const joined = await tx
          .update(conversationParticipant)
          .set({
            membership: "joined",
            status: "active",
            departedAt: null,
            lastReadAt: sql`(select last_message_at from conversation where id = ${args.conversationId})`,
          })
          .where(
            and(
              eq(conversationParticipant.conversationId, args.conversationId),
              eq(conversationParticipant.userId, args.userId),
              eq(conversationParticipant.membership, "invited"),
            ),
          )
          .returning({ id: conversationParticipant.userId });
        if (joined[0]) {
          return { conversationId: args.conversationId, requiresConfirmation: false };
        }
      }
      if (row?.membership === "invited" && row.blocked === true && !confirmBlocked) {
        return { conversationId: args.conversationId, requiresConfirmation: true };
      }
      throw new ORPCError("CONFLICT", {
        message: "This invitation is no longer available or the group is full.",
      });
    }),
  );
}

export async function renameGroup(
  db: PgDatabase,
  args: { conversationId: string; actorId: string; name: string },
) {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      await lockUsers(tx, [args.actorId]);
      if (!(await lockGroupConversation(tx, args.conversationId, args.actorId))) {
        throw new ORPCError("NOT_FOUND");
      }
      await tx
        .update(conversation)
        .set({ name: args.name })
        .where(eq(conversation.id, args.conversationId));
      return { conversationId: args.conversationId };
    }),
  );
}

async function depart(db: PgDatabase, conversationId: string, actorId: string, targetId: string) {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      await lockUsers(tx, actorId === targetId ? [actorId] : [actorId, targetId]);
      const locked = await tx.execute<{ id: string }>(sql`
        select c.id from conversation c
        inner join conversation_participant p
          on p.conversation_id = c.id and p.user_id = ${actorId} and p.membership = 'joined'
        where c.id = ${conversationId}
          and ${eligibleAccount(actorId)}
        for no key update of c`);
      if (!locked.rows[0]) throw new ORPCError("NOT_FOUND");

      const rows = await tx
        .update(conversationParticipant)
        .set({
          membership: actorId === targetId ? "left" : "removed",
          status: "hidden",
          departedAt: statementNow,
        })
        .where(
          and(
            eq(conversationParticipant.conversationId, conversationId),
            eq(conversationParticipant.userId, targetId),
            eq(conversationParticipant.membership, "joined"),
          ),
        )
        .returning({ userId: conversationParticipant.userId });
      if (!rows[0]) throw new ORPCError("NOT_FOUND");
      return { conversationId };
    }),
  );
}

export function leaveGroup(db: PgDatabase, conversationId: string, actorId: string) {
  return depart(db, conversationId, actorId, actorId);
}

export function removeGroupMember(
  db: PgDatabase,
  conversationId: string,
  actorId: string,
  targetId: string,
) {
  return depart(db, conversationId, actorId, targetId);
}
