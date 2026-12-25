import { and, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PgDatabase } from "@my-tuums/db";
import { conversation, conversationParticipant, message, user } from "@my-tuums/db/schema";
import { publishMessageEvent, type MessageNotifier } from "./message-events.js";
import { bannedOf, blockedBetween, deactivated, deactivatedOf } from "./visibility.js";

/**
 * What `./messages.ts` and `./message-groups.ts` share: group membership, the
 * request-visibility rule, the per-inviter budgets, the one group-member
 * projection and who hears of a change.
 */

/** The conversation row's other direct participant, whichever side the viewer is on. */
export function otherOfConversation(me: string) {
  return sql`(case when ${conversation.userAId} = ${me}
    then ${conversation.userBId} else ${conversation.userAId} end)`;
}

/**
 * A direct conversation the viewer can no longer open: blocked in either
 * direction, or the other person's account waits for its deletion (they cannot
 * be messaged, and their thread stays out of sight until they sign back in).
 */
export function directClosed(me: string, other: string | SQLWrapper) {
  const closed = alias(user, "closed");
  return sql`(${blockedBetween(me, other)}
    or exists (select 1 from "user" closed
      where closed.id = ${other} and ${deactivatedOf(closed)}))`;
}

/**
 * Whether a message's sender waits for deletion. A scalar subquery on purpose:
 * an `exists` lets Postgres scan every account once instead of seeking each sender.
 */
export const senderDeactivated = sql<boolean>`(
  select ${deactivated} from ${user} where ${user.id} = ${message.senderId}
)`.mapWith(Boolean);

/** A joined member of a group conversation, independent of inbox hiding. */
export function joinedGroup(conversationId: string | SQLWrapper, viewerId: string) {
  return sql`exists (select 1 from conversation_participant gp
    inner join conversation gc on gc.id = gp.conversation_id
    where gc.id = ${conversationId} and gc.kind = 'group'
      and gp.user_id = ${viewerId} and gp.membership = 'joined')`;
}

/** The sender's account still exists and carries no ban in force. */
export function eligibleAccount(viewerId: string) {
  return sql`exists (select 1 from "user" where "user".id = ${viewerId} and ${notBanned()})`;
}

function notBanned() {
  return sql`not ${bannedOf(user)}`;
}

/** Counts recipients, not requests, across all groups and all recipient states. */
export function invitationBudget(viewerId: string, count: number) {
  return sql`(select count(*) from conversation_participant
      where invited_by = ${viewerId} and invited_at > clock_timestamp() - interval '1 hour') + ${count} <= 10
    and (select count(*) from conversation_participant
      where invited_by = ${viewerId} and invited_at > clock_timestamp() - interval '1 day') + ${count} <= 30`;
}

/** A block between the viewer and any joined member of the conversation. */
export function blockedMember(conversationId: string, viewerId: string) {
  return sql<boolean>`exists (select 1 from conversation_participant gp
    inner join user_block on
      ((user_block.blocker_id = ${viewerId} and user_block.blocked_id = gp.user_id)
      or (user_block.blocked_id = ${viewerId} and user_block.blocker_id = gp.user_id))
    where gp.conversation_id = ${conversationId} and gp.membership = 'joined')`.mapWith(Boolean);
}

/**
 * Whether a pending row is worth showing in the viewer's requests: a one-to-one
 * request must not cross a block; a group invitation needs at least one joined
 * member and must not come from a blocked inviter. Hidden silently.
 */
export function requestVisible(me: string) {
  return sql`(case when ${conversation.kind} = 'group'
    then exists (select 1 from conversation_participant joined
        where joined.conversation_id = ${conversation.id} and joined.membership = 'joined')
      and (${conversationParticipant.invitedBy} is null
        or not ${blockedBetween(me, conversationParticipant.invitedBy)})
    else not ${directClosed(me, otherOfConversation(me))} end)`;
}

/** The joined members of a group, as the wire card array (ordered by user id). A deactivated account is not listed. */
export interface GroupMember {
  id: string;
  name: string;
  username: string | null;
  displayUsername: string | null;
  image: string | null;
}

export function groupMembersSelection() {
  const u = alias(user, "u");
  return sql<GroupMember[]>`coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', u.id, 'name', u.name, 'username', u.username,
      'displayUsername', u.display_username, 'image', u.image) order by u.id)
    from conversation_participant gp inner join "user" u on u.id = gp.user_id
    where gp.conversation_id = ${conversation.id} and gp.membership = 'joined'
      and not ${deactivatedOf(u)}
  ), '[]'::jsonb)`;
}

/** Tell these members' hubs that a conversation moved. Best effort, after the commit. */
export async function publishToMembers(
  context: { messageNotifier: MessageNotifier | null },
  userIds: readonly string[],
  conversationId: string,
  kind: "message" | "conversation",
) {
  await Promise.all(
    userIds.map((userId) =>
      publishMessageEvent(context.messageNotifier, userId, { kind, conversationId }),
    ),
  );
}

/**
 * Tell the current members' hubs that a conversation moved, and for a
 * "conversation" change the invited too: they see its name. Whoever left, was
 * removed or declined hears nothing. Best effort: the mutation has committed
 * and a failed audience read must not undo it.
 */
export async function notifyConversation(
  context: { db: Pick<PgDatabase, "select">; messageNotifier: MessageNotifier | null },
  conversationId: string,
  kind: "message" | "conversation",
) {
  try {
    const participants = await context.db
      .select({ userId: conversationParticipant.userId })
      .from(conversationParticipant)
      .where(
        and(
          eq(conversationParticipant.conversationId, conversationId),
          inArray(
            conversationParticipant.membership,
            kind === "message" ? ["joined"] : ["joined", "invited"],
          ),
        ),
      );
    await publishToMembers(
      context,
      participants.map(({ userId }) => userId),
      conversationId,
      kind,
    );
  } catch {
    // Best effort after commit; reconnect/focus recovers.
  }
}
