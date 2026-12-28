import { sql, type SQL } from "drizzle-orm";
import { opaqueIdSchema } from "@my-tuums/gaming-contract";
import { game, postSteamGameCard, userGamingAccount } from "@my-tuums/db/schema";
import { z } from "zod";
import { MATCH_CARD_TOKEN_MAX_LENGTH } from "./constants.js";
import { AppError } from "./errors.js";
import { activeGamingLink } from "./match-card.js";
import { outerPostOwner, qualified, type AttachmentOwnerPost } from "./post-media.js";
import { createTokenSigner } from "./signed-token.js";
import type { PgTx } from "./transactions.js";

/**
 * The Steam game a post shows: a copy that lives in `post_steam_game_card` and
 * nowhere else, under the same rules as a match card (`match-card.ts`). Never put
 * the Steam name in it. Nothing here calls Gaming.
 */

/** The text `composer_steam_consent`. Change it when that text changes meaning. */
const STEAM_GAME_CARD_CONSENT_VERSION = "2026-12-28.1";

const cardSchema = z.object({
  appId: z.int32().positive(),
  name: z.string().min(1),
  igdbId: z.int32().positive().nullable(),
  playtimeMinutes: z.int().nonnegative(),
  achievements: z.object({ unlocked: z.int().nonnegative(), total: z.int().positive() }).nullable(),
  /** When Gaming read it from Steam. */
  capturedAt: z.iso.datetime(),
});
export type SteamGameCard = z.infer<typeof cardSchema>;

/** The card as a post shows it: the catalog's page and cover are read live, so they stay current. */
export type PostSteamGameCard = Omit<SteamGameCard, "igdbId"> & {
  game: { slug: string; coverMediaPath: string | null } | null;
};

/** Beside a post's attachments, and hidden exactly when `postAttachmentsSelection()` hides them. */
export function postSteamGameCardSelection(
  owner: AttachmentOwnerPost = outerPostOwner(),
): SQL<PostSteamGameCard | null> {
  return sql<PostSteamGameCard | null>`(
    select jsonb_build_object(
      'appId', ${qualified(postSteamGameCard.appId)},
      'name', ${qualified(postSteamGameCard.name)},
      'playtimeMinutes', ${qualified(postSteamGameCard.playtimeMinutes)},
      'achievements', case when ${qualified(postSteamGameCard.achievementsTotal)} is not null
        then jsonb_build_object(
          'unlocked', ${qualified(postSteamGameCard.achievementsUnlocked)},
          'total', ${qualified(postSteamGameCard.achievementsTotal)}
        ) end,
      'capturedAt', to_char(${qualified(postSteamGameCard.capturedAt)} at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'game', (
        select jsonb_build_object(
          'slug', ${qualified(game.slug)},
          'coverMediaPath', ${qualified(game.coverMediaPath)}
        )
        from ${game} where ${qualified(game.igdbId)} = ${qualified(postSteamGameCard.igdbId)}
      )
    )
    from ${postSteamGameCard}
    where ${qualified(postSteamGameCard.postId)} = ${owner.id}
      and ${owner.removedAt} is null and ${owner.deletedAt} is null
  )`;
}

const TOKEN_TTL_MS = 10 * 60_000;

const tokenSchema = z.object({
  purpose: z.literal("steam-game-card"),
  userId: z.string().min(1),
  linkId: opaqueIdSchema,
  steamGameCard: cardSchema,
  /** Milliseconds since the epoch. */
  expiresAt: z.int().positive(),
});
type Grant = Pick<z.infer<typeof tokenSchema>, "userId" | "linkId" | "steamGameCard">;

/** Lets `createPost` store a game it did not fetch, as the match card's signer does for a match. */
export function createSteamGameCardTokenSigner(secret: string) {
  const { sign, open } = createTokenSigner(secret, {
    name: "Steam game card",
    maxLength: MATCH_CARD_TOKEN_MAX_LENGTH,
    schema: tokenSchema,
  });
  return {
    async sign(grant: Grant, now: number = Date.now()) {
      const expiresAt = now + TOKEN_TTL_MS;
      const token = await sign({ purpose: "steam-game-card", ...grant, expiresAt });
      return { token, expiresAt: new Date(expiresAt) };
    },
    async verify(raw: string, userId: string, now: number = Date.now()): Promise<Grant | null> {
      const grant = await open(raw);
      return grant && grant.userId === userId && grant.expiresAt > now ? grant : null;
    },
  };
}
export type SteamGameCardTokenSigner = ReturnType<typeof createSteamGameCardTokenSigner>;

export function steamGameCardRefused() {
  return new AppError("BAD_REQUEST", {
    message: "This game can no longer be posted. Choose it again.",
    data: { reason: "STEAM_GAME_CARD_INVALID" },
  });
}

/**
 * Stores the card in the transaction that publishes its post, which has locked the
 * author. An unlink in progress wins, as it does over a match card. Counts are refused
 * unless the consent to achievements is active now: a new token then has none.
 */
export async function insertPostSteamGameCard(
  tx: PgTx,
  postId: string,
  { steamGameCard: card, ...link }: Grant,
): Promise<void> {
  // SHARE and not KEY SHARE: turning achievements off must wait for this card, or its trigger misses it.
  const [held] = await activeGamingLink(tx, "steam", link).for("share", { of: userGamingAccount });
  if (!held || (card.achievements && !held.achievementsConsentedAt)) throw steamGameCardRefused();
  await tx.insert(postSteamGameCard).values({
    postId,
    linkId: held.linkId,
    appId: card.appId,
    name: card.name,
    igdbId: card.igdbId,
    playtimeMinutes: card.playtimeMinutes,
    achievementsUnlocked: card.achievements?.unlocked,
    achievementsTotal: card.achievements?.total,
    capturedAt: new Date(card.capturedAt),
    consentVersion: STEAM_GAME_CARD_CONSENT_VERSION,
  });
}
