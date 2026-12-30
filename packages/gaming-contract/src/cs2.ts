import * as z from "zod";
import { isoDateTimeSchema, opaqueIdSchema } from "./rpc.js";

// Counter-Strike 2 on FACEIT, since 1.7.0. Beside the Riot shapes, not in them: those need a region,
// a queue, a patch and a start, which FACEIT does not give.

const count = z.int().nonnegative();

/** The linked player's own numbers, as FACEIT gives them. Never a score of ours. */
export const faceitAccountDtoSchema = z.object({
  /** 1 to 10. A number without an upper bound, so that a new level breaks nobody. */
  level: count.nullable(),
  elo: count.nullable(),
  region: z.string().max(16).nullable(),
  /** Null when the player has not finished a match. */
  lifetime: z
    .object({
      matches: count,
      winRatePercent: count,
      headshotPercent: count,
      /** FACEIT's own average, such as 1.34. */
      kdRatio: z.number().nonnegative(),
    })
    .nullable(),
});
export type FaceitAccountDto = z.infer<typeof faceitAccountDtoSchema>;

/** `roomId`, and `.2` or `.3` behind it for the later maps of a series: one card is one map. */
export const cs2MatchIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,64}(?:\.[2-9])?$/);

/** The linked player's side only. MyTuums stores it as a snapshot. */
export const cs2MatchCardDtoSchema = z.object({
  v: z.literal(1),
  matchId: cs2MatchIdSchema,
  /** For the link to FACEIT's page of the match. */
  roomId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  /** Such as "de_mirage". */
  map: z.string().max(64),
  /** FACEIT gives no start for it. */
  finishedAt: isoDateTimeSchema,
  result: z.enum(["win", "loss", "draw"]),
  /** FACEIT's `Final Score`: the player's own rounds after a win, a loss and overtime (seen 2026-12-30). */
  roundsWon: count,
  /** `Rounds` minus `Final Score`. */
  roundsLost: count,
  kills: count,
  deaths: count,
  assists: count,
  headshotPercent: count,
  mvps: count,
  /** Null for some matches before 2025. */
  adr: z.number().nonnegative().nullable(),
});
export type Cs2MatchCardDto = z.infer<typeof cs2MatchCardDtoSchema>;

export const sharedCs2MatchDtoSchema = z.object({
  matchId: cs2MatchIdSchema,
  finishedAt: isoDateTimeSchema,
  /** Null after a draw, when FACEIT's answer does not tell. */
  sameTeam: z.boolean().nullable(),
  viewerCard: cs2MatchCardDtoSchema,
  targetCard: cs2MatchCardDtoSchema,
});
export type SharedCs2MatchDto = z.infer<typeof sharedCs2MatchDtoSchema>;

/** One point of the Elo chart. */
export const eloPointDtoSchema = z.object({
  elo: count,
  level: count,
  capturedAt: isoDateTimeSchema,
});
export type EloPointDto = z.infer<typeof eloPointDtoSchema>;

/** Case matters to FACEIT too: another case is another address, and answers 404. */
export const faceitNicknameSchema = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);

export const cs2AccountSchema = z.object({ accountId: opaqueIdSchema });
