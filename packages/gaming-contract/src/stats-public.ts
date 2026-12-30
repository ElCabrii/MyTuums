import * as z from "zod";
import {
  cs2AccountSchema,
  cs2MatchCardDtoSchema,
  cs2MatchIdSchema,
  eloPointDtoSchema,
  faceitAccountDtoSchema,
  faceitNicknameSchema,
} from "./cs2.js";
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

export const cs2ProfilePageDtoSchema = z.object({
  nickname: z.string(),
  /** Null until the first sync, and when FACEIT no longer has the player. */
  account: faceitAccountDtoSchema.nullable(),
  /** Oldest first. Absent on the pages after the first one. */
  eloHistory: z.array(eloPointDtoSchema).optional(),
  /** Newest first. */
  recentMatches: z.array(cs2MatchCardDtoSchema),
  nextCursor: cursorSchema.nullable(),
  sync: syncDtoSchema,
});
export type Cs2ProfilePageDto = z.infer<typeof cs2ProfilePageDtoSchema>;

export const cs2MatchPageDtoSchema = z.object({
  nickname: z.string(),
  match: cs2MatchCardDtoSchema,
});
export type Cs2MatchPageDto = z.infer<typeof cs2MatchPageDtoSchema>;

/** Whose sign-in an opt-out uses, since 1.7.0. Absent means Riot, as before. */
const optOutProvider = z.enum(["riot", "faceit"]).optional();

/**
 * Made and checked by Gaming alone, and single-use with the provider's code. Whatever stats-web
 * passes on came from the address bar. It may read the language with `optOutStateLocale`.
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
   * Riot sends the person back to `optOutPath("callback", locale)`, and FACEIT to
   * `faceitOptOutPath("callback")`. `authorizeUrl` already holds `state`. PROVIDER_DISABLED while
   * that provider's sign-in is closed.
   */
  beginOptOut: rpcMethod(
    z.object({ locale: localeSchema, provider: optOutProvider }),
    z.object({ authorizeUrl: z.url({ protocol: /^https?$/ }), state: optOutState }),
    ["PROVIDER_DISABLED"],
  ),
  /**
   * "done" whether the account was known or not: anything else would tell whether it was here.
   * "expired": the state or the code is old, used or forged. "unavailable": the provider did not answer.
   */
  completeOptOut: rpcMethod(
    z.object({
      code: authorizationCodeSchema,
      state: optOutState,
      provider: optOutProvider,
      /** Since 1.7.0. FACEIT's `iss`, as in the proof of a link. */
      issuer: z.string().max(256).optional(),
    }),
    z.object({ status: z.enum(["done", "expired", "unavailable"]) }),
  ),
  /** The four below since 1.7.0: the first four, for CS2 on FACEIT. There is no redirect of a case. */
  resolveCs2Profile: rpcMethod(
    z.object({ nickname: faceitNicknameSchema }),
    z.discriminatedUnion("decision", [
      cs2AccountSchema.extend({ decision: z.literal("ok"), ...cacheKeyFields }),
      z.object({ decision: z.literal("not_found") }),
    ]),
  ),
  loadCs2ProfilePage: rpcMethod(
    cs2AccountSchema.extend({ cursor: cursorSchema.optional() }),
    z.discriminatedUnion("status", [
      z.object({ status: z.literal("ok"), ...cacheKeyFields, data: cs2ProfilePageDtoSchema }),
      z.object({ status: z.literal("not_found") }),
    ]),
    ["BAD_CURSOR"],
  ),
  loadCs2MatchPage: rpcMethod(
    cs2AccountSchema.extend({ matchId: cs2MatchIdSchema }),
    z.discriminatedUnion("status", [
      z.object({ status: z.literal("ok"), ...cacheKeyFields, data: cs2MatchPageDtoSchema }),
      z.object({ status: z.literal("not_found") }),
    ]),
  ),
  requestCs2Refresh: rpcMethod(
    cs2AccountSchema,
    z.discriminatedUnion("status", [
      z.object({ status: z.literal("queued") }),
      z.object({ status: z.literal("cooldown"), retryAt: isoDateTimeSchema }),
      z.object({ status: z.literal("not_found") }),
    ]),
  ),
};

type Phase1b = typeof statsPublicPhase1bContract;

/** The private entrypoint only stats-web binds. */
export type StatsPublicService = {
  health: (call: Call) => Promise<z.infer<typeof healthResultSchema>>;
} & {
  [Name in keyof Phase1b]?: RpcSignature<Phase1b[Name]>;
};
