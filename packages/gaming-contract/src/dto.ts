import * as z from "zod";
import { faceitAccountDtoSchema } from "./cs2.js";
import { dota2RecentDtoSchema } from "./dota2.js";
import { isoDateTimeSchema, opaqueIdSchema } from "./rpc.js";
import { regionSchema } from "./url.js";

const count = z.int().nonnegative();

export const providerSchema = z.enum(["steam", "riot", "chesscom", "faceit"]);
export type Provider = z.infer<typeof providerSchema>;

/** The Riot games of Phase 1B. */
export const riotGameSchema = z.enum(["lol", "tft"]);
export type RiotGame = z.infer<typeof riotGameSchema>;

export const syncDtoSchema = z.object({
  status: z.enum(["never", "queued", "running", "ok", "failed", "provider_private"]),
  lastSyncedAt: isoDateTimeSchema.nullable(),
  nextRefreshAt: isoDateTimeSchema.nullable(),
});
export type SyncDto = z.infer<typeof syncDtoSchema>;

/** Riot's own rank. Never a derived MMR or ELO, which Riot's policy forbids. */
export const rankDtoSchema = z.object({
  game: riotGameSchema,
  region: z.string(),
  queue: z.string(),
  tier: z.string(),
  division: z.string().nullable(),
  leaguePoints: count,
  wins: count,
  losses: count,
  capturedAt: isoDateTimeSchema,
});
export type RankDto = z.infer<typeof rankDtoSchema>;

/** One point of the rank chart. */
export const rankPointDtoSchema = rankDtoSchema.pick({
  queue: true,
  tier: true,
  division: true,
  leaguePoints: true,
  capturedAt: true,
});
export type RankPointDto = z.infer<typeof rankPointDtoSchema>;

/** Riot's own match ID, such as "EUW1_7012345678". */
export const matchIdSchema = z.string().min(1).max(128);

/** The linked player's side only, never another player. MyTuums stores it as a snapshot. */
export const matchCardDtoSchema = z.object({
  v: z.literal(1),
  matchId: matchIdSchema,
  game: riotGameSchema,
  queue: z.string(),
  patch: z.string(),
  startedAt: isoDateTimeSchema,
  durationSeconds: count,
  result: z.enum(["win", "loss", "remake"]).nullable(),
  /** TFT only. */
  placement: z.int().min(1).max(8).nullable(),
  unit: z.object({ id: z.string(), name: z.string(), iconKey: z.string().nullable() }).nullable(),
  stats: z.object({ kills: count, deaths: count, assists: count, cs: count }).nullable(),
  traits: z.array(z.object({ id: z.string(), name: z.string(), tier: count })),
});
export type MatchCardDto = z.infer<typeof matchCardDtoSchema>;

export const sharedMatchDtoSchema = z.object({
  matchId: matchIdSchema,
  game: riotGameSchema,
  startedAt: isoDateTimeSchema,
  sameTeam: z.boolean(),
  viewerCard: matchCardDtoSchema,
  targetCard: matchCardDtoSchema,
});
export type SharedMatchDto = z.infer<typeof sharedMatchDtoSchema>;

/** One game of a Riot account. */
export const accountGameDtoSchema = z.object({
  game: riotGameSchema,
  /** Null until the first sync has found where the account plays it. */
  region: regionSchema.nullable(),
  /** The English stats.mytuums.com path, or null when the profile is not public. */
  publicPath: z.string().startsWith("/").nullable(),
  sync: syncDtoSchema,
});
export type AccountGameDto = z.infer<typeof accountGameDtoSchema>;

/** One way of playing on Chess.com. Never a rank: `rankDtoSchema` is Riot's. */
export const chessRatingDtoSchema = z.object({
  current: count,
  best: count.nullable(),
  wins: count,
  losses: count,
  draws: count,
});
export type ChessRatingDto = z.infer<typeof chessRatingDtoSchema>;

/** Since 1.6.0. The linked player's own numbers, as Chess.com gives them. */
export const chessAccountDtoSchema = z.object({
  /** Such as "GM". A text, so that a new one breaks nobody. */
  title: z.string().max(8).nullable(),
  league: z.string().max(32).nullable(),
  /** A field for each, not a list with an enum: another one can then be added. Null when never played. */
  rapid: chessRatingDtoSchema.nullable(),
  blitz: chessRatingDtoSchema.nullable(),
  bullet: chessRatingDtoSchema.nullable(),
  daily: chessRatingDtoSchema.nullable(),
  puzzleHighest: count.nullable(),
  puzzleRushBest: count.nullable(),
});
export type ChessAccountDto = z.infer<typeof chessAccountDtoSchema>;

export const gamingAccountDtoSchema = z.object({
  linkId: opaqueIdSchema,
  provider: providerSchema,
  displayName: z.string(),
  /** The English stats.mytuums.com path, or null when the profile is not public. */
  publicPath: z.string().startsWith("/").nullable(),
  steam: z
    .object({
      gameCount: count,
      totalPlaytimeMinutes: count,
      /** Since 1.2.0. Absent or null until achievements are on and counted. */
      achievementsUnlocked: count.nullable().optional(),
    })
    .nullable(),
  /** Empty in Phase 1A. */
  topRanks: z.array(rankDtoSchema).max(3),
  sync: syncDtoSchema,
  /** Riot only, since 1.1.0. `publicPath` and `sync` above repeat the first one, for older callers. */
  games: z.array(accountGameDtoSchema).optional(),
  /** Chess.com only, since 1.6.0. Null until the first sync, and when the player is not found. */
  chess: chessAccountDtoSchema.nullable().optional(),
  /** FACEIT only, since 1.7.0. Null until the first sync, and when the player is not found. */
  faceit: faceitAccountDtoSchema.nullable().optional(),
  /**
   * Steam only, since 1.8.0. Absent while Gaming has Dota 2 closed, and null while its owner has it off
   * or has paused the account. `recent` is null until a match is stored.
   */
  dota2: z
    .object({ sync: syncDtoSchema, recent: dota2RecentDtoSchema.nullable() })
    .nullable()
    .optional(),
});
export type GamingAccountDto = z.infer<typeof gamingAccountDtoSchema>;

export const steamLibraryItemDtoSchema = z.object({
  appId: z.int().positive(),
  name: z.string(),
  /** MyTuums attaches its own game page and cover by this ID. */
  igdbId: z.int().positive().nullable(),
  playtimeMinutes: count,
  playtime2wMinutes: count,
  lastPlayedAt: isoDateTimeSchema.nullable(),
  /** Since 1.2.0. Two counts and nothing else. Null when off, not counted yet, or the game has none. */
  achievements: z.object({ unlocked: count, total: z.int().positive() }).nullable().optional(),
});
export type SteamLibraryItemDto = z.infer<typeof steamLibraryItemDtoSchema>;

/** Since 1.3.0. What one linked account holds of one game. */
export const accountGameDataDtoSchema = z.object({
  linkId: opaqueIdSchema,
  /** Null when the provider has none, as Riot. 0 can also mean that Steam hides it. */
  playtimeMinutes: count.nullable(),
  /** As in `steamLibraryItemDtoSchema`. */
  achievements: z.object({ unlocked: count, total: z.int().positive() }).nullable(),
  /** Riot only, highest first. Empty when unranked. */
  ranks: z.array(rankDtoSchema),
  /** FACEIT only, since 1.7.0: the item for IGDB's Counter-Strike 2. */
  faceit: faceitAccountDtoSchema.optional(),
});
export type AccountGameDataDto = z.infer<typeof accountGameDataDtoSchema>;
