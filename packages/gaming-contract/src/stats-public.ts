import * as z from "zod";
import {
  matchCardDtoSchema,
  matchIdSchema,
  rankDtoSchema,
  rankPointDtoSchema,
  riotGameSchema,
  syncDtoSchema,
} from "./dto.js";
import {
  authorizationCodeSchema,
  cursorSchema,
  isoDateTimeSchema,
  opaqueIdSchema,
  rpcMethod,
  rpcResultSchema,
  type Call,
  type RpcSignature,
} from "./rpc.js";
import { localeSchema, regionSchema } from "./url.js";

export const healthResultSchema = rpcResultSchema(z.object({ status: z.literal("ok") }));

const cacheKeyFields = {
  /** Both belong in the page's cache key, so an opt-out takes effect at once. */
  rev: z.int().min(1),
  privacyEpoch: z.int().nonnegative(),
};

const accountGame = z.object({ accountId: opaqueIdSchema, game: riotGameSchema });

/** Whose page it is. */
const profileFields = {
  game: riotGameSchema,
  region: regionSchema,
  gameName: z.string(),
  tagLine: z.string(),
};

export const profilePageDtoSchema = z.object({
  ...profileFields,
  ranks: z.array(rankDtoSchema),
  /** Oldest first. Absent on the pages after the first one. */
  rankHistory: z.array(rankPointDtoSchema).optional(),
  /** Newest first. */
  recentMatches: z.array(matchCardDtoSchema),
  nextCursor: cursorSchema.nullable(),
  sync: syncDtoSchema,
});
export type ProfilePageDto = z.infer<typeof profilePageDtoSchema>;

/** The profile's own side only. Nobody else in the match is on the page, even when linked. */
export const matchPageDtoSchema = z.object({ ...profileFields, match: matchCardDtoSchema });
export type MatchPageDto = z.infer<typeof matchPageDtoSchema>;

/**
 * Made and checked by Gaming alone, and single-use with Riot's code. Whatever stats-web
 * passes on came from the address bar.
 */
const optOutState = z.string().regex(/^[A-Za-z0-9._-]{32,512}$/);

/**
 * Phase 1B, final since 1.1.0. Unknown, un-opted-in, paused and opted-out profiles all answer the same
 * "not_found": the reason must not cross this boundary.
 */
export const statsPublicPhase1bContract = {
  resolveProfile: rpcMethod(
    z.object({
      game: riotGameSchema,
      region: regionSchema,
      name: z.string().min(1).max(64),
      tag: z.string().min(1).max(32),
    }),
    z.discriminatedUnion("decision", [
      z.object({
        decision: z.literal("ok"),
        accountId: opaqueIdSchema,
        canonicalSlug: z.string(),
        ...cacheKeyFields,
      }),
      /** The current Riot ID in another case or spacing, never a former one. */
      z.object({
        decision: z.literal("redirect_case"),
        canonicalPath: z.string().startsWith("/"),
      }),
      z.object({ decision: z.literal("not_found") }),
    ]),
  ),
  /** Runs the publication gate again, since the profile may have closed since `resolveProfile`. */
  loadProfilePage: rpcMethod(
    accountGame.extend({ cursor: cursorSchema.optional() }),
    z.discriminatedUnion("status", [
      z.object({ status: z.literal("ok"), ...cacheKeyFields, data: profilePageDtoSchema }),
      z.object({ status: z.literal("not_found") }),
    ]),
    ["BAD_CURSOR"],
  ),
  /** The same gate. A match this profile did not play is "not_found" too. */
  loadMatchPage: rpcMethod(
    accountGame.extend({ matchId: matchIdSchema }),
    z.discriminatedUnion("status", [
      z.object({ status: z.literal("ok"), ...cacheKeyFields, data: matchPageDtoSchema }),
      z.object({ status: z.literal("not_found") }),
    ]),
  ),
  /** The same gate. A sync that is already running or waiting answers "queued". */
  requestPublicRefresh: rpcMethod(
    accountGame,
    z.discriminatedUnion("status", [
      z.object({ status: z.literal("queued") }),
      z.object({ status: z.literal("cooldown"), retryAt: isoDateTimeSchema }),
      z.object({ status: z.literal("not_found") }),
    ]),
  ),
  /**
   * Riot sends the person back to `optOutPath("callback", locale)`. `authorizeUrl` already
   * holds `state`. PROVIDER_DISABLED until Riot has approved its sign-in.
   */
  beginOptOut: rpcMethod(
    z.object({ locale: localeSchema }),
    z.object({ authorizeUrl: z.url({ protocol: /^https?$/ }), state: optOutState }),
    ["PROVIDER_DISABLED"],
  ),
  /**
   * "done" whether the account was known or not: anything else would tell whether it was here.
   * "expired": the state or the code is old, used or forged. "unavailable": Riot did not answer.
   */
  completeOptOut: rpcMethod(
    z.object({ code: authorizationCodeSchema, state: optOutState }),
    z.object({ status: z.enum(["done", "expired", "unavailable"]) }),
  ),
};

type Phase1b = typeof statsPublicPhase1bContract;

/** The private entrypoint only stats-web binds. */
export type StatsPublicService = {
  health: (call: Call) => Promise<z.infer<typeof healthResultSchema>>;
} & {
  [Name in keyof Phase1b]?: RpcSignature<Phase1b[Name]>;
};
