import { sql } from "drizzle-orm";
import { moderationAction, post, user } from "@my-tuums/db/pg/schema";

/**
 * The Postgres twin of `../moderation-action-state.ts`: what an audit row's
 * target is, whether the action is still in force, and whether it is still the
 * latest of its kind. The pg audit row has one `target_id`; the type says how
 * to read it.
 */
export const moderationActionState = {
  recipientId: sql<string | null>`case when moderation_action.target_type = 'user'
    then moderation_action.target_id
    else (select ${post.authorId} from ${post}
      where ${post.id} = moderation_action.target_id) end`,
  current: sql<boolean>`case moderation_action.action
    when 'post_removed' then exists (select 1 from ${post}
      where ${post.id} = moderation_action.target_id and ${post.removedAt} is not null)
    when 'user_suspended' then exists (select 1 from ${user}
      where ${user.id} = moderation_action.target_id and ${user.banned}
      and ${user.banExpires} > clock_timestamp())
    when 'user_banned' then exists (select 1 from ${user}
      where ${user.id} = moderation_action.target_id and ${user.banned}
      and ${user.banExpires} is null)
    when 'role_changed' then exists (select 1 from ${user}
      where ${user.id} = moderation_action.target_id
      and jsonb_typeof(moderation_action.details -> 'newRole') = 'string'
      and moderation_action.details ->> 'newRole' <> ''
      and ${user.role} = moderation_action.details ->> 'newRole')
    else false end`.mapWith(Boolean),
  latest: sql<boolean>`not exists (select 1 from ${moderationAction} as newer_action
    where newer_action.target_type = moderation_action.target_type
      and newer_action.action = moderation_action.action
      and newer_action.target_id = moderation_action.target_id
      and (newer_action.created_at, newer_action.id)
        > (moderation_action.created_at, moderation_action.id))`.mapWith(Boolean),
};
