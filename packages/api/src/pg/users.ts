import { ORPCError } from "@orpc/server";
import { and, desc, eq, not, sql, type AnyColumn } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { follow, followRequest, user, userBadge } from "@my-tuums/db/pg/schema";
import { normalizeUsername, USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH } from "@my-tuums/auth/rules";
import { z } from "zod";
import { displayProfileBadges } from "../badges.js";
import { FOLLOW_PAGE_SIZE, FOLLOW_PAGE_SIZE_MAX } from "../constants.js";
import { createCursorCodec } from "../cursor.js";
import { keysetPage } from "./pagination.js";
import { effectivelyBanned, invisibleUser, privateUserHidden, visibleUser } from "./visibility.js";
import { acceptFollowRequest } from "./follow-lifecycle.js";

/** The Postgres port of the read half of `../users.ts`. */

type UserCardTable = {
  id: AnyColumn;
  name: AnyColumn;
  username: AnyColumn;
  displayUsername: AnyColumn;
  image: AnyColumn;
};
type UserCard<T extends UserCardTable> = {
  id: T["id"];
  name: T["name"];
  username: T["username"];
  displayUsername: T["displayUsername"];
  image: T["image"];
};

/** The author card: the same five columns as D1, from an aliased or plain table. */
export function userCardColumns(): UserCard<typeof user>;
export function userCardColumns<T extends UserCardTable>(u: T): UserCard<T>;
export function userCardColumns(u: UserCardTable = user): UserCard<UserCardTable> {
  return {
    id: u.id,
    name: u.name,
    username: u.username,
    displayUsername: u.displayUsername,
    image: u.image,
  };
}

/**
 * The public shape of a user — the same privacy boundary as D1, column for
 * column. Never add `email`, `twoFactorEnabled`, `lastLoginMethod`, `role` or
 * a preference column; `pg/users.equivalence.test.ts` pins the exact key set.
 */
export const publicUserColumns = {
  id: user.id,
  name: user.name,
  username: user.username,
  displayUsername: user.displayUsername,
  image: user.image,
  bio: user.bio,
  bannerImage: user.bannerImage,
  createdAt: user.createdAt,
  isPrivate: user.isPrivate,
};

const followerCount = sql<number>`(
  select count(*) from ${follow} where ${follow.followingId} = ${user.id}
)`;

const followingCount = sql<number>`(
  select count(*) from ${follow} where ${follow.followerId} = ${user.id}
)`;

/** The stamped `user_badge` ids as an array; `array_agg` is null for none. */
const stampedBadges = sql<string[]>`coalesce((
  select array_agg(${userBadge.badge}) from ${userBadge} where ${userBadge.userId} = ${user.id}
), '{}'::text[])`;

export function viewerIsFollowing(viewerId: string) {
  return sql<boolean>`exists (
    select 1 from ${follow}
    where ${follow.followingId} = ${user.id} and ${follow.followerId} = ${viewerId}
  )`.mapWith(Boolean);
}

export function viewerHasRequested(viewerId: string) {
  return sql<boolean>`exists (
    select 1 from ${followRequest}
    where ${followRequest.targetId} = ${user.id} and ${followRequest.requesterId} = ${viewerId}
  )`.mapWith(Boolean);
}

/** Follow-list cursor: ties break on the listed user's text id, like D1. */
const followCursor = createCursorCodec(z.string().min(1));

/** The handle bounds D1 validates against — imported there from the account rules. */
const usernameInput = z.string().trim().min(USERNAME_MIN_LENGTH).max(USERNAME_MAX_LENGTH);

/** The procedure boundary's refusal, so a bad handle never reaches SQL. */
function parseUsername(raw: string): string {
  const result = usernameInput.safeParse(raw);
  if (!result.success) {
    throw new ORPCError("BAD_REQUEST", { message: "Invalid username." });
  }
  return result.data;
}

async function resolveGraphTarget(
  db: Pick<PgDatabase, "select">,
  username: string,
  viewerId: string,
): Promise<{ id: string; suspended: boolean; isPrivate: boolean | null }> {
  const [found] = await db
    .select({ id: user.id, suspended: effectivelyBanned, isPrivate: user.isPrivate })
    .from(user)
    .where(and(eq(user.username, normalizeUsername(username)), not(invisibleUser(viewerId))))
    .limit(1);

  if (!found) throw new ORPCError("NOT_FOUND", { message: "No such user." });
  return found;
}

async function isGraphLockedForViewer(
  db: Pick<PgDatabase, "select">,
  targetId: string,
  targetIsPrivate: boolean | null,
  viewerId: string,
): Promise<boolean> {
  if (!targetIsPrivate || targetId === viewerId) return false;
  const [edge] = await db
    .select({ followerId: follow.followerId })
    .from(follow)
    .where(and(eq(follow.followerId, viewerId), eq(follow.followingId, targetId)))
    .limit(1);
  return !edge;
}

/**
 * The account-level privacy default a new post inherits when the caller omits
 * `isPrivate`: a private account posts private by default. Null reads public.
 */
export async function accountPrivacyDefault(
  db: Pick<PgDatabase, "select">,
  userId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ isPrivate: user.isPrivate })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row?.isPrivate ?? false;
}

export async function getProfileByUsername(
  db: Pick<PgDatabase, "select">,
  args: { username: string; viewerId: string },
) {
  const parsed = parseUsername(args.username);
  const [found] = await db
    .select({
      ...publicUserColumns,
      followerCount,
      followingCount,
      viewerIsFollowing: viewerIsFollowing(args.viewerId),
      hasRequested: viewerHasRequested(args.viewerId),
      suspended: effectivelyBanned,
      stampedBadges,
    })
    .from(user)
    .where(and(eq(user.username, normalizeUsername(parsed)), not(invisibleUser(args.viewerId))))
    .limit(1);

  if (!found) throw new ORPCError("NOT_FOUND", { message: "No such user." });

  const { stampedBadges: stamped, ...profile } = found;

  if (profile.suspended) {
    return {
      ...profile,
      name: profile.username ?? "",
      image: null,
      bio: null,
      bannerImage: null,
      followerCount: 0,
      followingCount: 0,
      viewerIsFollowing: false,
      hasRequested: false,
      badges: [],
    };
  }

  return {
    ...profile,
    badges: displayProfileBadges({ stampedBadgeIds: stamped }),
  };
}

type FollowListArgs = {
  username: string;
  viewerId: string;
  cursor?: string | undefined;
  limit?: number | undefined;
};

async function followList(
  db: Pick<PgDatabase, "select">,
  args: FollowListArgs,
  side: "followers" | "following",
) {
  const target = await resolveGraphTarget(db, parseUsername(args.username), args.viewerId);
  if (target.suspended) return { items: [], nextCursor: null };
  if (await isGraphLockedForViewer(db, target.id, target.isPrivate, args.viewerId)) {
    return { items: [], nextCursor: null };
  }

  const limit = Math.min(args.limit ?? FOLLOW_PAGE_SIZE, FOLLOW_PAGE_SIZE_MAX);
  const isOwnGraph = target.id === args.viewerId;
  const listedId = side === "followers" ? follow.followerId : follow.followingId;
  const targetSide = side === "followers" ? follow.followingId : follow.followerId;
  const joinedSide = side === "followers" ? follow.followerId : follow.followingId;

  const filters = [
    eq(targetSide, target.id),
    visibleUser(args.viewerId),
    ...(isOwnGraph ? [] : [not(privateUserHidden(args.viewerId))]),
  ];

  const selection = {
    ...publicUserColumns,
    followedAt: follow.createdAt,
    viewerIsFollowing: viewerIsFollowing(args.viewerId),
    hasRequested: viewerHasRequested(args.viewerId),
  };

  return keysetPage({
    codec: followCursor,
    cursor: args.cursor,
    limit,
    selection,
    createdAt: follow.createdAt,
    createdAtField: "followedAt",
    id: listedId,
    idField: "id",
    fetchPage: (cursorFilter) =>
      db
        .select(selection)
        .from(follow)
        .innerJoin(user, eq(user.id, joinedSide))
        .where(and(...filters, cursorFilter))
        .orderBy(desc(follow.createdAt), desc(listedId))
        .limit(limit + 1),
  });
}

export function listFollowers(db: Pick<PgDatabase, "select">, args: FollowListArgs) {
  return followList(db, args, "followers");
}

export function listFollowing(db: Pick<PgDatabase, "select">, args: FollowListArgs) {
  return followList(db, args, "following");
}

/** The viewer's inbound request inbox, newest first. */
export async function listFollowRequests(
  db: Pick<PgDatabase, "select">,
  args: { viewerId: string; cursor?: string | undefined; limit?: number | undefined },
) {
  const limit = Math.min(args.limit ?? FOLLOW_PAGE_SIZE, FOLLOW_PAGE_SIZE_MAX);
  const filters = [eq(followRequest.targetId, args.viewerId), visibleUser(args.viewerId)];

  const selection = {
    ...publicUserColumns,
    requestedAt: followRequest.createdAt,
    viewerIsFollowing: viewerIsFollowing(args.viewerId),
    hasRequested: viewerHasRequested(args.viewerId),
  };

  return keysetPage({
    codec: followCursor,
    cursor: args.cursor,
    limit,
    selection,
    createdAt: followRequest.createdAt,
    createdAtField: "requestedAt",
    id: followRequest.requesterId,
    idField: "id",
    fetchPage: (cursorFilter) =>
      db
        .select(selection)
        .from(followRequest)
        .innerJoin(user, eq(user.id, followRequest.requesterId))
        .where(and(...filters, cursorFilter))
        .orderBy(desc(followRequest.createdAt), desc(followRequest.requesterId))
        .limit(limit + 1),
  });
}

/**
 * `followRequest.accept`'s procedure tail: the count, plus whether the
 * acceptor follows the requester back.
 */
export async function acceptRequestAndReport(
  db: PgDatabase,
  args: { requesterId: string; targetId: string },
) {
  const followerCount = await acceptFollowRequest(db, args.requesterId, args.targetId);
  const [backEdge] = await db
    .select({ followerId: follow.followerId })
    .from(follow)
    .where(and(eq(follow.followerId, args.targetId), eq(follow.followingId, args.requesterId)))
    .limit(1);
  return {
    userId: args.requesterId,
    followerCount,
    viewerIsFollowing: backEdge !== undefined,
  };
}
