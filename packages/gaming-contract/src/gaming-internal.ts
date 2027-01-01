import * as z from "zod";
import { cs2MatchCardDtoSchema, cs2MatchIdSchema, sharedCs2MatchDtoSchema } from "./cs2.js";
import { dota2MatchCardDtoSchema, dota2MatchIdSchema, sharedDota2MatchDtoSchema } from "./dota2.js";
import {
  accountGameDataDtoSchema,
  gamingAccountDtoSchema,
  matchCardDtoSchema,
  matchIdSchema,
  providerSchema,
  riotGameSchema,
  sharedMatchDtoSchema,
  steamLibraryItemDtoSchema,
  syncDtoSchema,
} from "./dto.js";
import {
  authorizationCodeSchema,
  cursorSchema,
  isoDateTimeSchema,
  opaqueIdSchema,
  pageSchema,
  rpcMethod,
  type RpcSignature,
} from "./rpc.js";

const linkIds = z.array(opaqueIdSchema).min(1).max(10);
const pageLimit = z.int().min(1).max(100);
/** Gaming stores it as a Postgres `integer`, and a new link starts at 0. */
const revision = z.int32().min(1);
const token = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
/** PKCE's alphabet and bounds (RFC 7636). */
const codeVerifier = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/);
/** Gaming still checks the exact value: this only bounds it. */
const returnUrl = z.url({ protocol: /^https?$/ }).max(2048);

const steamProofSchema = z.object({
  kind: z.literal("steam_openid"),
  params: z
    .record(z.string().min(1).max(64), z.string().max(2048))
    .refine((params) => Object.keys(params).length <= 32, "Too many parameters"),
  expectedReturnTo: returnUrl,
});
const riotProofSchema = z.object({
  kind: z.literal("riot_rso"),
  code: authorizationCodeSchema,
  codeVerifier,
  nonce: token,
  /** The `returnTo` of `beginLink`, letter for letter. */
  redirectUri: returnUrl,
});

/** Since 1.6.0. */
const chesscomProofSchema = z.object({
  kind: z.literal("chesscom_oauth"),
  code: authorizationCodeSchema,
  codeVerifier,
  nonce: token,
  /** The `returnTo` of `beginLink`, letter for letter. */
  redirectUri: returnUrl,
});

/**
 * Since 1.7.0. Seen live on 2026-12-30: the scope `openid` alone gives `guid` and `nickname`. The ID
 * token does not echo `nonce`, so PKCE, `state`, `iss`, `aud` and `exp` protect the sign-in, and
 * `guid`, `sub` and the Data API's `player_id` are one ID.
 */
const faceitProofSchema = chesscomProofSchema.extend({
  kind: z.literal("faceit_oauth"),
  /** The `iss` of the return address (RFC 9207). FACEIT sends "https://api.faceit.com/auth". */
  issuer: z.string().max(256).optional(),
});

const linkFields = {
  linkId: opaqueIdSchema,
  /** This user's other links, so Gaming spots a self-relink without learning who they are. */
  existingUserLinkIds: z.array(opaqueIdSchema).max(10),
};

/** Phase 1A: each method's input and result, the one definition both repositories parse with. */
export const gamingInternalContract = {
  beginLink: rpcMethod(
    z.object({
      provider: providerSchema,
      state: token,
      nonce: token,
      codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      returnTo: returnUrl,
    }),
    z.object({ authorizeUrl: z.url({ protocol: /^https?$/ }) }),
    ["PROVIDER_DISABLED"],
  ),

  /**
   * Idempotent by `linkId`: an existing link is returned before the proof is used.
   * An account another user holds answers ALREADY_LINKED (HTTP 409 in MyTuums) and
   * is never transferred. Relinking an account this user already holds returns the
   * surviving link as `reusedLinkId`.
   *
   * MyTuums calls it only after a fresh consent for this `linkId`, so a verified Riot
   * proof also ends an earlier opt-out of that account.
   */
  linkAccount: rpcMethod(
    z.discriminatedUnion("provider", [
      z.object({ ...linkFields, provider: z.literal("steam"), proof: steamProofSchema }),
      z.object({ ...linkFields, provider: z.literal("riot"), proof: riotProofSchema }),
      z.object({ ...linkFields, provider: z.literal("chesscom"), proof: chesscomProofSchema }),
      z.object({ ...linkFields, provider: z.literal("faceit"), proof: faceitProofSchema }),
    ]),
    z.object({
      displayName: z.string(),
      created: z.boolean(),
      reusedLinkId: opaqueIdSchema.nullable(),
    }),
    ["PROOF_INVALID", "PROVIDER_UNAVAILABLE", "ALREADY_LINKED", "LINK_ENDED"],
  ),

  /** An unknown ID answers `removed: false` and still blocks a late `linkAccount`. */
  unlinkAccount: rpcMethod(
    z.object({ linkId: opaqueIdSchema }),
    z.object({ removed: z.boolean() }),
  ),

  /** Applies only when `linkRevision` is newer, so reordered retries are safe. */
  updateLinkPreferences: rpcMethod(
    z.object({
      linkId: opaqueIdSchema,
      linkRevision: revision,
      publicProfile: z.boolean(),
      syncLibrary: z.boolean(),
      /** Since 1.2.0, Steam only. False deletes the stored counts; absent changes nothing. */
      syncAchievements: z.boolean().optional(),
      /** Since 1.8.0, Steam only. False deletes the stored matches; absent changes nothing. */
      syncDota2: z.boolean().optional(),
      paused: z.boolean(),
    }),
    z.object({ appliedRevision: revision }),
    ["NOT_FOUND"],
  ),

  getUserGamingSummary: rpcMethod(
    z.object({ linkIds }),
    z.object({ accounts: z.array(gamingAccountDtoSchema) }),
  ),

  getSteamLibrary: rpcMethod(
    z.object({
      linkId: opaqueIdSchema,
      sort: z.enum(["playtime", "recent", "name", "achievements"]),
      q: z.string().min(1).max(100).optional(),
      matchedOnly: z.boolean().optional(),
      minPlaytimeMinutes: z.int().nonnegative().optional(),
      /** Since 1.5.0. This one game, or none. An older service ignores it, so check the answer. */
      appId: z.int().positive().optional(),
      cursor: cursorSchema.optional(),
      limit: pageLimit,
    }),
    pageSchema(steamLibraryItemDtoSchema).extend({ sync: syncDtoSchema }),
    ["NOT_FOUND", "BAD_CURSOR"],
  ),

  requestRefresh: rpcMethod(
    z.object({ linkId: opaqueIdSchema }),
    z.object({ status: z.enum(["queued", "running"]), nextRefreshAt: isoDateTimeSchema }),
    ["COOLDOWN", "NOT_FOUND"],
  ),

  /** `core-jobs` only: pages through every live link for the drift check. */
  reconcileLinks: rpcMethod(
    z.object({ cursor: cursorSchema.optional(), limit: z.int().min(1).max(1000) }),
    z.object({
      linkIds: z.array(opaqueIdSchema),
      /**
       * Since 1.1.0: links that ended in the last seven days, on either side. An opt-out ends
       * one here first, and MyTuums then deletes that link and its posted match cards. A link
       * in neither list is lost, not ended. `limit` and `cursor` cover both lists together.
       */
      endedLinkIds: z.array(opaqueIdSchema).optional(),
      nextCursor: cursorSchema.nullable(),
    }),
  ),
};

/** Phase 1B, final since 1.1.0, and what came later. A deployed service may not have these methods yet. */
export const gamingInternalPhase1bContract = {
  listRecentMatches: rpcMethod(
    z.object({
      linkIds,
      game: riotGameSchema.optional(),
      cursor: cursorSchema.optional(),
      limit: pageLimit,
    }),
    /** `linkId` says whose match it is when several links were asked for. */
    pageSchema(matchCardDtoSchema.extend({ linkId: opaqueIdSchema.optional() })),
    ["BAD_CURSOR"],
  ),
  getMatchCard: rpcMethod(
    z.object({ linkId: opaqueIdSchema, matchId: matchIdSchema }),
    /** `matchStartedAt` is `startedAt`: what MyTuums counts the 13 months of a posted card from. */
    matchCardDtoSchema.extend({ matchStartedAt: isoDateTimeSchema }),
    ["NOT_FOUND"],
  ),
  getSharedMatches: rpcMethod(
    z.object({
      viewerLinkIds: linkIds,
      targetLinkIds: linkIds,
      game: riotGameSchema.optional(),
      cursor: cursorSchema.optional(),
      limit: pageLimit,
    }),
    pageSchema(sharedMatchDtoSchema).extend({
      total: z.int().nonnegative(),
      totalIsCapped: z.boolean(),
    }),
    ["BAD_CURSOR"],
  ),
  /**
   * Since 1.3.0; up to 200 links since 1.4.0. At most one item for each link, in no promised order.
   * An account without the game, paused, private or not read yet has none.
   */
  getGameData: rpcMethod(
    z.object({
      linkIds: z.array(opaqueIdSchema).min(1).max(200),
      igdbId: z.int32().positive(),
    }),
    z.object({ items: z.array(accountGameDataDtoSchema) }),
  ),
  /** The three below since 1.7.0: CS2 on FACEIT, by the rules of the three Riot ones above. */
  listCs2Matches: rpcMethod(
    z.object({ linkIds, cursor: cursorSchema.optional(), limit: pageLimit }),
    pageSchema(cs2MatchCardDtoSchema.extend({ linkId: opaqueIdSchema })),
    ["BAD_CURSOR"],
  ),
  getCs2MatchCard: rpcMethod(
    z.object({ linkId: opaqueIdSchema, matchId: cs2MatchIdSchema }),
    cs2MatchCardDtoSchema,
    ["NOT_FOUND"],
  ),
  getSharedCs2Matches: rpcMethod(
    z.object({
      viewerLinkIds: linkIds,
      targetLinkIds: linkIds,
      cursor: cursorSchema.optional(),
      limit: pageLimit,
    }),
    pageSchema(sharedCs2MatchDtoSchema).extend({
      total: z.int().nonnegative(),
      totalIsCapped: z.boolean(),
    }),
    ["BAD_CURSOR"],
  ),
  /** The three below since 1.8.0: Dota 2 on Steam, by the rules of the CS2 ones above. */
  listDota2Matches: rpcMethod(
    z.object({ linkIds, cursor: cursorSchema.optional(), limit: pageLimit }),
    pageSchema(dota2MatchCardDtoSchema.extend({ linkId: opaqueIdSchema })),
    ["BAD_CURSOR"],
  ),
  getDota2MatchCard: rpcMethod(
    z.object({ linkId: opaqueIdSchema, matchId: dota2MatchIdSchema }),
    dota2MatchCardDtoSchema,
    ["NOT_FOUND"],
  ),
  getSharedDota2Matches: rpcMethod(
    z.object({
      viewerLinkIds: linkIds,
      targetLinkIds: linkIds,
      cursor: cursorSchema.optional(),
      limit: pageLimit,
    }),
    pageSchema(sharedDota2MatchDtoSchema).extend({
      total: z.int().nonnegative(),
      totalIsCapped: z.boolean(),
    }),
    ["BAD_CURSOR"],
  ),
};

type Phase1a = typeof gamingInternalContract;
type Phase1b = typeof gamingInternalPhase1bContract;

/** The private entrypoint MyTuums binds. Breaking changes become `GamingInternalServiceV2`. */
export type GamingInternalService = {
  [Name in keyof Phase1a]: RpcSignature<Phase1a[Name]>;
} & {
  [Name in keyof Phase1b]?: RpcSignature<Phase1b[Name]>;
};
