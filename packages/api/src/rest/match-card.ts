import { z } from "@hono/zod-openapi";
import type { PostMatchCard } from "../match-card.js";
import { isoDateTime } from "./schema.js";

/** Riot matches as the gaming routes and the posts both send them. */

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

export function wireMatchCard(card: PostMatchCard["card"]) {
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
export function wirePostMatchCard(matchCard: PostMatchCard) {
  return {
    version: matchCard.version,
    game: matchCard.game,
    matchId: matchCard.matchId,
    matchStartedAt: matchCard.matchStartedAt,
    card: wireMatchCard(matchCard.card),
  };
}
