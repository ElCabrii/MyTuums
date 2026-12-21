import { sql, type SQLWrapper } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { follow, post, user, userBlock } from "@my-tuums/db/schema";

/**
 * The Postgres twin of `../visibility.ts`: the one filter every surface
 * applies so no view of a user or their posts can drift from another's.
 *
 * Ban expiry has exactly one clock rule on this side: a ban is in force when
 * `banned` is set and `ban_expires` is either null (permanent) or later than
 * `clock_timestamp()`. The database clock is read per call, never in
 * JavaScript and never `now()` (the transaction's start time), so a long
 * transaction cannot resurrect an expired sentence.
 *
 * A NULL viewer id compares equal to no block row, exactly as on D1: the
 * anonymous reader is hidden from banned authors and from no blocks, because
 * a block is a relationship between two accounts.
 */

/** The columns the builders read from a `user` row: the table or any alias of it. */
export type UserVisibilityColumns = {
  id: AnyPgColumn;
  banned: AnyPgColumn;
  banExpires: AnyPgColumn;
  deletionRequestedAt: AnyPgColumn;
  isPrivate: AnyPgColumn;
};

/** The columns the builders read from a `post` row: `post` or any alias of it. */
export type PostVisibilityColumns = {
  isPrivate: AnyPgColumn;
  authorId: AnyPgColumn;
};

/** True when the given `user` row carries a ban that is currently in force. */
export function bannedOf(u: Pick<UserVisibilityColumns, "banned" | "banExpires">) {
  return sql<boolean>`(
  ${u.banned} and (${u.banExpires} is null or ${u.banExpires} > clock_timestamp())
)`.mapWith(Boolean);
}

/** `bannedOf` over the un-aliased `user` table. */
export const effectivelyBanned = bannedOf(user);

/**
 * True while the account waits for its deletion (docs/product.md): the owner
 * asked for it and the grace period has not ended. Such an account is hidden
 * from everyone, like a ban, but is not a moderation state, so the profile
 * answers 404 rather than the suspended stub and moderators' ban views ignore it.
 */
export function deactivatedOf(u: Pick<UserVisibilityColumns, "deletionRequestedAt">) {
  return sql<boolean>`(${u.deletionRequestedAt} is not null)`.mapWith(Boolean);
}

/** `deactivatedOf` over the un-aliased `user` table. */
export const deactivated = deactivatedOf(user);

export function invisibleAuthorOf(
  viewerId: string | null,
  authorId: AnyPgColumn,
  u: Pick<UserVisibilityColumns, "banned" | "banExpires" | "deletionRequestedAt">,
) {
  return sql<boolean>`(
    ${bannedOf(u)}
    or ${deactivatedOf(u)}
    or exists (
      select 1 from ${userBlock}
      where ${userBlock.blockerId} = ${authorId} and ${userBlock.blockedId} = ${viewerId}
    )
    or exists (
      select 1 from ${userBlock}
      where ${userBlock.blockerId} = ${viewerId} and ${userBlock.blockedId} = ${authorId}
    )
  )`.mapWith(Boolean);
}

/**
 * The author of the `post` row an outer query is over, seen from `viewerId`.
 * An account tombstone has no author (`post.author_id is null`, migration
 * 0012): there is nobody to hide, so a thread query that left-joins `user`
 * keeps it. Inner-joining queries never see one, which is how feeds, search
 * and bookmarks stay free of tombstones.
 */
export function invisibleAuthor(viewerId: string | null) {
  return sql<boolean>`(${post.authorId} is not null and ${invisibleAuthorOf(viewerId, post.authorId, user)})`.mapWith(
    Boolean,
  );
}

/**
 * A block between two people, in either direction. Accepts the other side as
 * an id or as a column expression, exactly like D1's `blockedBetween`; a null
 * viewer matches no row.
 */
export function blockedBetween(viewerId: string | null, other: string | SQLWrapper) {
  return sql<boolean>`exists (
    select 1 from ${userBlock}
    where (${userBlock.blockerId} = ${viewerId} and ${userBlock.blockedId} = ${other})
       or (${userBlock.blockerId} = ${other} and ${userBlock.blockedId} = ${viewerId})
  )`.mapWith(Boolean);
}

/** The block half of visibility for a given `user` row, without the ban. */
export function blockedWithOf(viewerId: string | null, u: Pick<UserVisibilityColumns, "id">) {
  return sql<boolean>`(
    exists (
      select 1 from ${userBlock}
      where ${userBlock.blockerId} = ${u.id} and ${userBlock.blockedId} = ${viewerId}
    )
    or exists (
      select 1 from ${userBlock}
      where ${userBlock.blockerId} = ${viewerId} and ${userBlock.blockedId} = ${u.id}
    )
  )`.mapWith(Boolean);
}

/**
 * The `user` row an outer query is over, when `viewerId` may not look it up by
 * handle: blocked in either direction, or waiting for deletion.
 */
export function invisibleUser(viewerId: string | null) {
  return sql<boolean>`(${deactivated} or ${blockedWithOf(viewerId, user)})`.mapWith(Boolean);
}

/** The full user-list filter: an active ban or a pending deletion hides, a block in either direction hides. */
export function visibleUser(viewerId: string | null) {
  return sql<boolean>`(not ${effectivelyBanned} and not ${invisibleUser(viewerId)})`.mapWith(
    Boolean,
  );
}

/** A post whose own flag or author is private and whose viewer may not read it. */
export function privatePostHiddenOf(
  viewerId: string | null,
  p: PostVisibilityColumns,
  u: Pick<UserVisibilityColumns, "isPrivate">,
) {
  if (viewerId === null) {
    return sql<boolean>`(
      ${u.isPrivate} is true or ${p.isPrivate} is true
    )`.mapWith(Boolean);
  }
  return sql<boolean>`(
    (${u.isPrivate} is true or ${p.isPrivate} is true)
    and ${p.authorId} <> ${viewerId}
    and not exists (
      select 1 from ${follow}
      where ${follow.followerId} = ${viewerId} and ${follow.followingId} = ${p.authorId}
    )
  )`.mapWith(Boolean);
}

/** `privatePostHiddenOf` over the un-aliased `post`/`user` tables. */
export function privatePostHidden(viewerId: string | null) {
  return privatePostHiddenOf(viewerId, post, user);
}

/** A private account the viewer may not enumerate (follower/following lists, reposter cards). */
export function privateUserHiddenOf(
  viewerId: string | null,
  u: Pick<UserVisibilityColumns, "id" | "isPrivate">,
) {
  if (viewerId === null) {
    return sql<boolean>`${u.isPrivate} is true`.mapWith(Boolean);
  }
  return sql<boolean>`(
    ${u.isPrivate} is true
    and ${u.id} <> ${viewerId}
    and not exists (
      select 1 from ${follow}
      where ${follow.followerId} = ${viewerId} and ${follow.followingId} = ${u.id}
    )
  )`.mapWith(Boolean);
}

/** `privateUserHiddenOf` over the un-aliased `user` table. */
export function privateUserHidden(viewerId: string | null) {
  return privateUserHiddenOf(viewerId, user);
}
