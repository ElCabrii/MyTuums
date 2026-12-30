import { z } from "@hono/zod-openapi";
import type { PostCs2MatchCard, PostRiotMatchCard } from "../match-card.js";
import { isoDateTime } from "./schema.js";

/** Riot and CS2 matches as the gaming routes and the posts both send them. */

export const riotGameSchema = z.enum(["lol", "tft"]);

/** One player's side of a match, never anyone else's. */
export const matchCardSchema = z
  .object({
    matchId: z.string(),
    game: riotGameSchema,
    queue: z.string(),
    patch: z.string(),
    startedAt: isoDateTime,
    durationSeconds: z.number().int(),
    result: z.enum(["win", "loss", "remake"]).nullable(),
    /** Teamfight Tactics only: 1 to 8. */
    placement: z.number().int().nullable(),
    /** What was played, with its icon's key. */
    unit: z.object({ id: z.string(), name: z.string(), iconKey: z.string().nullable() }).nullable(),
    stats: z
      .object({
        kills: z.number().int(),
        deaths: z.number().int(),
        assists: z.number().int(),
        cs: z.number().int(),
      })
      .nullable(),
    traits: z.array(z.object({ id: z.string(), name: z.string(), tier: z.number().int() })),
  })
  .openapi("MatchCard");

/** The match a post shows: a copy that never changes. `version` is the shape of `card`. */
export const postMatchCardSchema = z.object({
  version: z.number().int(),
  game: riotGameSchema,
  matchId: z.string(),
  matchStartedAt: isoDateTime,
  card: matchCardSchema,
});

/** One player's side of a Counter-Strike 2 map on FACEIT, never anyone else's. */
export const cs2MatchCardSchema = z
  .object({
    /** One map. The later maps of a series share their `roomId`. */
    matchId: z.string(),
    /** FACEIT's page of the match is `https://www.faceit.com/{en|fr}/cs2/room/{roomId}`. */
    roomId: z.string(),
    /** Such as `de_mirage`. */
    map: z.string(),
    finishedAt: isoDateTime,
    result: z.enum(["win", "loss", "draw"]),
    roundsWon: z.number().int(),
    roundsLost: z.number().int(),
    kills: z.number().int(),
    deaths: z.number().int(),
    assists: z.number().int(),
    headshotPercent: z.number().int(),
    mvps: z.number().int(),
    /** Average damage per round. Null for some older matches. */
    adr: z.number().nullable(),
  })
  .openapi("Cs2MatchCard");

/** The CS2 match a post shows: a copy that never changes, beside `postMatchCardSchema` and never with it. */
export const postCs2MatchCardSchema = z.object({
  matchId: z.string(),
  /** When the map ended: FACEIT gives no start. */
  matchStartedAt: isoDateTime,
  card: cs2MatchCardSchema,
});

export function wireMatchCard(card: PostRiotMatchCard["card"]) {
  return {
    matchId: card.matchId,
    game: card.game,
    queue: card.queue,
    patch: card.patch,
    startedAt: card.startedAt,
    durationSeconds: card.durationSeconds,
    result: card.result,
    placement: card.placement,
    unit: card.unit && { id: card.unit.id, name: card.unit.name, iconKey: card.unit.iconKey },
    stats: card.stats && {
      kills: card.stats.kills,
      deaths: card.stats.deaths,
      assists: card.stats.assists,
      cs: card.stats.cs,
    },
    traits: card.traits.map(({ id, name, tier }) => ({ id, name, tier })),
  };
}

/** The link stays inside: a post does not say which account it came from. */
export function wirePostMatchCard(matchCard: PostRiotMatchCard) {
  return {
    version: matchCard.version,
    game: matchCard.game,
    matchId: matchCard.matchId,
    matchStartedAt: matchCard.matchStartedAt,
    card: wireMatchCard(matchCard.card),
  };
}

export function wireCs2MatchCard(card: PostCs2MatchCard["card"]) {
  return {
    matchId: card.matchId,
    roomId: card.roomId,
    map: card.map,
    finishedAt: card.finishedAt,
    result: card.result,
    roundsWon: card.roundsWon,
    roundsLost: card.roundsLost,
    kills: card.kills,
    deaths: card.deaths,
    assists: card.assists,
    headshotPercent: card.headshotPercent,
    mvps: card.mvps,
    adr: card.adr,
  };
}

export function wirePostCs2MatchCard({ matchId, matchStartedAt, card }: PostCs2MatchCard) {
  return { matchId, matchStartedAt, card: wireCs2MatchCard(card) };
}
