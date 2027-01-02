import * as z from "zod";
import { isoDateTimeSchema } from "./rpc.js";

// Dota 2 on Steam, since 1.8.0. Only with its own consent, and only the linked player's own line.

const count = z.int().nonnegative();

/** Valve's 64-bit number, as text: a bigint has no JSON form. Far below 2^53 (9,1e9 in 2027-01). */
export const dota2MatchIdSchema = z.string().regex(/^[1-9]\d{0,15}$/);
const hero = z.object({ id: z.int().positive(), name: z.string().min(1).max(64) });

/** The linked player's side only. MyTuums stores it as a snapshot. */
export const dota2MatchCardDtoSchema = z.object({
  v: z.literal(1),
  matchId: dota2MatchIdSchema,
  startedAt: isoDateTimeSchema,
  durationSeconds: count,
  hero,
  /** Valve's own number, such as 22 for All Pick. Without an upper bound, so a new mode breaks nobody. */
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
export type Dota2MatchCardDto = z.infer<typeof dota2MatchCardDtoSchema>;

export const sharedDota2MatchDtoSchema = z.object({
  matchId: dota2MatchIdSchema,
  startedAt: isoDateTimeSchema,
  sameTeam: z.boolean(),
  viewerCard: dota2MatchCardDtoSchema,
  targetCard: dota2MatchCardDtoSchema,
});
export type SharedDota2MatchDto = z.infer<typeof sharedDota2MatchDtoSchema>;

/** Counted over the newest stored matches, at most 50. Never a rank: Valve gives none. */
export const dota2RecentDtoSchema = z.object({
  matches: z.int().positive().max(50),
  wins: count,
  kills: count,
  deaths: count,
  assists: count,
  /** Most played first. */
  topHeroes: z.array(hero.extend({ matches: z.int().positive(), wins: count })).max(3),
});
export type Dota2RecentDto = z.infer<typeof dota2RecentDtoSchema>;
