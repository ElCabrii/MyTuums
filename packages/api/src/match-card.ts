import { and, eq, not, sql, type SQL } from "drizzle-orm";
import { opaqueIdSchema } from "@my-tuums/gaming-contract";
import type { PgDatabase } from "@my-tuums/db";
import { postMatchCard, user, userGamingAccount } from "@my-tuums/db/schema";
import { z } from "zod";
import { MATCH_CARD_RETENTION_MONTHS, MATCH_CARD_TOKEN_MAX_LENGTH } from "./constants.js";
import { AppError } from "./errors.js";
import { outerPostOwner, qualified, type AttachmentOwnerPost } from "./post-media.js";
import { createTokenSigner } from "./signed-token.js";
import type { PgTx } from "./transactions.js";
import { deactivated, effectivelyBanned } from "./visibility.js";

/**
 * The Riot, CS2 or Dota 2 match a post shows: a copy that lives in `post_match_card` and
 * nowhere else, so that deleting the row deletes the data. Never put `card` in a
 * report, a notification, a snapshot or a cache. Nothing here calls Gaming.
 */

const count = z.int().nonnegative();
const storedGame = z.enum(["lol", "tft"]);
const storedMatchId = z.string().min(1).max(128);

/**
 * What the rows of version 1 hold. Frozen, and on purpose not the contract's schema:
 * a field that Gaming adds to its version 1 is missing from every card already
 * stored, and requiring it would hide them. Store a new shape under a new version.
 */
const storedCardV1 = z.object({
  v: z.literal(1),
  matchId: storedMatchId,
  game: storedGame,
  queue: z.string(),
  patch: z.string(),
  startedAt: z.iso.datetime(),
  durationSeconds: count,
  result: z.enum(["win", "loss", "remake"]).nullable(),
  placement: z.int().min(1).max(8).nullable(),
  unit: z.object({ id: z.string(), name: z.string(), iconKey: z.string().nullable() }).nullable(),
  stats: z.object({ kills: count, deaths: count, assists: count, cs: count }).nullable(),
  traits: z.array(z.object({ id: z.string(), name: z.string(), tier: count })),
});

/** What the rows of version 2 hold, a CS2 map from FACEIT, under the same rule. */
const storedCs2Card = z.object({
  v: z.literal(1),
  matchId: storedMatchId,
  roomId: z.string().max(64),
  map: z.string().max(64),
  finishedAt: z.iso.datetime(),
  result: z.enum(["win", "loss", "draw"]),
  roundsWon: count,
  roundsLost: count,
  kills: count,
  deaths: count,
  assists: count,
  headshotPercent: count,
  mvps: count,
  adr: z.number().nonnegative().nullable(),
});

/** What the rows of version 3 hold, a Dota 2 match from Steam, under the same rule. */
const storedDota2Card = z.object({
  v: z.literal(1),
  matchId: storedMatchId,
  startedAt: z.iso.datetime(),
  durationSeconds: count,
  hero: z.object({ id: z.int().positive(), name: z.string().max(64) }),
  gameMode: count,
  isRanked: z.boolean(),
  side: z.enum(["radiant", "dire"]),
  result: z.enum(["win", "loss"]),
  kills: count,
  deaths: count,
  assists: count,
  lastHits: count,
  denies: count,
  goldPerMinute: count,
  experiencePerMinute: count,
});

/** A row of `post_match_card`; `version` says how to read `card`. Unknown versions do not parse. */
const postMatchCardSchema = z.discriminatedUnion("version", [
  z.object({
    version: z.literal(1),
    game: storedGame,
    matchId: storedMatchId,
    matchStartedAt: z.iso.datetime(),
    card: storedCardV1,
  }),
  z.object({
    version: z.literal(2),
    game: z.literal("cs2"),
    matchId: storedMatchId,
    /** When the map ended: FACEIT gives no start. */
    matchStartedAt: z.iso.datetime(),
    card: storedCs2Card,
  }),
  z.object({
    version: z.literal(3),
    game: z.literal("dota2"),
    matchId: storedMatchId,
    matchStartedAt: z.iso.datetime(),
    card: storedDota2Card,
  }),
]);
export type PostMatchCard = z.infer<typeof postMatchCardSchema>;
export type PostRiotMatchCard = Extract<PostMatchCard, { version: 1 }>;
export type PostCs2MatchCard = Extract<PostMatchCard, { version: 2 }>;
export type PostDota2MatchCard = Extract<PostMatchCard, { version: 3 }>;

/** Whose link a card of this version comes from. A card is refused on a link of any other provider. */
const CARD_PROVIDER = { 1: "riot", 2: "faceit", 3: "steam" } as const satisfies Record<
  PostMatchCard["version"],
  string
>;

/** Null for no card, and for a card this release cannot read: the post is still shown. */
export function readPostMatchCard(stored: PostMatchCard | null): PostMatchCard | null {
  return postMatchCardSchema.nullable().catch(null).parse(stored);
}

/** Beside a post's attachments, and hidden exactly when `postAttachmentsSelection()` hides them. */
export function postMatchCardSelection(
  owner: AttachmentOwnerPost = outerPostOwner(),
): SQL<PostMatchCard | null> {
  return sql<PostMatchCard | null>`(
    select jsonb_build_object(
      'version', ${qualified(postMatchCard.version)},
      'game', ${qualified(postMatchCard.game)},
      'matchId', ${qualified(postMatchCard.matchId)},
      'matchStartedAt', to_char(${qualified(postMatchCard.matchStartedAt)} at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'card', ${qualified(postMatchCard.card)}
    )
    from ${postMatchCard}
    where ${qualified(postMatchCard.postId)} = ${owner.id}
      and ${owner.removedAt} is null and ${owner.deletedAt} is null
  )`;
}

const TOKEN_TTL_MS = 10 * 60_000;

const tokenSchema = z.object({
  purpose: z.literal("match-card"),
  userId: z.string().min(1),
  linkId: opaqueIdSchema,
  matchCard: postMatchCardSchema,
  /** Milliseconds since the epoch. */
  expiresAt: z.int().positive(),
});
type Grant = Pick<z.infer<typeof tokenSchema>, "userId" | "linkId" | "matchCard">;

/**
 * Lets `createPost` store a card it did not fetch. Gaming's answer is signed for
 * one person, one link and ten minutes, so a post never waits for Gaming and a
 * client cannot invent a match.
 */
export function createMatchCardTokenSigner(secret: string) {
  const { sign, open } = createTokenSigner(secret, {
    name: "Match card",
    maxLength: MATCH_CARD_TOKEN_MAX_LENGTH,
    schema: tokenSchema,
  });
  return {
    async sign(grant: Grant, now: number = Date.now()) {
      const expiresAt = now + TOKEN_TTL_MS;
      const token = await sign({ purpose: "match-card", ...grant, expiresAt });
      return { token, expiresAt: new Date(expiresAt) };
    },
    async verify(raw: string, userId: string, now: number = Date.now()): Promise<Grant | null> {
      const grant = await open(raw);
      return grant && grant.userId === userId && grant.expiresAt > now ? grant : null;
    },
  };
}
export type MatchCardTokenSigner = ReturnType<typeof createMatchCardTokenSigner>;

export function matchCardRefused() {
  return new AppError("BAD_REQUEST", {
    message: "This match can no longer be posted. Choose it again.",
    data: { reason: "MATCH_CARD_INVALID" },
  });
}

/** The person's own link at this provider, while nothing pauses it: no ban and no pending deletion. */
export function activeGamingLink(
  db: Pick<PgDatabase, "select">,
  provider: "steam" | "riot" | "faceit",
  { userId, linkId }: Pick<Grant, "userId" | "linkId">,
) {
  return db
    .select({
      linkId: userGamingAccount.linkId,
      achievementsConsentedAt: userGamingAccount.achievementsConsentedAt,
      dota2ConsentedAt: userGamingAccount.dota2ConsentedAt,
    })
    .from(userGamingAccount)
    .innerJoin(user, eq(user.id, userGamingAccount.userId))
    .where(
      and(
        eq(userGamingAccount.linkId, linkId),
        eq(userGamingAccount.userId, userId),
        eq(userGamingAccount.provider, provider),
        not(effectivelyBanned),
        not(deactivated),
      ),
    );
}

/**
 * Stores the card in the transaction that publishes its post, which has locked the
 * author. The link's own lock makes an unlink in progress win: it either refuses
 * the post here or deletes the card with the link. So does turning Dota 2 off, over a
 * Dota 2 card.
 */
export async function insertPostMatchCard(
  tx: PgTx,
  postId: string,
  { matchCard, ...link }: Grant,
): Promise<void> {
  const isDota2 = matchCard.version === 3;
  const [held] = await activeGamingLink(tx, CARD_PROVIDER[matchCard.version], link).for(
    // SHARE for Dota 2: turning it off must wait for this card, or its trigger misses it.
    isDota2 ? "share" : "key share",
    { of: userGamingAccount },
  );
  if (!held || (isDota2 && !held.dota2ConsentedAt)) throw matchCardRefused();
  const matchStartedAt = new Date(matchCard.matchStartedAt);
  const stored = await tx.execute(sql`
    insert into post_match_card (post_id, link_id, version, game, match_id, match_started_at, card)
    select ${postId}, ${link.linkId}, ${matchCard.version}::smallint, ${matchCard.game},
      ${matchCard.matchId}, ${matchStartedAt}::timestamptz, ${JSON.stringify(matchCard.card)}::jsonb
    where ${matchStartedAt}::timestamptz
      > clock_timestamp() - ${MATCH_CARD_RETENTION_MONTHS} * interval '1 month'`);
  if (!stored.rowCount) throw matchCardRefused();
}
