import { createRoute, z } from "@hono/zod-openapi";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  GAME_SLUG_MAX_LENGTH,
  SEARCH_QUERY_MAX_LENGTH,
} from "../../constants.js";
import {
  cs2MatchCardSchema,
  dota2MatchCardSchema,
  matchCardSchema,
  postCs2MatchCardSchema,
  postDota2MatchCardSchema,
  postMatchCardSchema,
  riotGameSchema,
} from "../match-card.js";
import { postSteamGameCardSchema } from "../steam-game-card.js";
import { errorResponse, isoDateTime, jsonResponse, pageOf, usernameParam } from "../schema.js";
import { userCardSchema } from "../user-card.js";

/**
 * Linked gaming accounts. A person links an account by signing in at the
 * provider; the private MyTuums-Gaming service checks that sign-in and keeps the
 * synced data. An error's specific cause is `details.reason`.
 */

/** What an answer can hold. Wider than what can be linked, so that no answer is refused for it. */
const providerSchema = z.enum(["steam", "riot", "chesscom", "faceit"]);
const linkableProviderSchema = z.enum(["steam", "riot", "faceit"]);
const visibilitySchema = z.enum(["everyone", "followers", "only_me"]);

/** One linked account as its owner sees it, settings included. */
export const gamingAccountSchema = z.object({
  linkId: z.string(),
  provider: providerSchema,
  displayName: z.string(),
  visibility: visibilitySchema,
  showRanks: z.boolean(),
  showLibrary: z.boolean(),
  showMatches: z.boolean(),
  publicStatsProfile: z.boolean(),
  /** Steam only, so always false for any other provider. */
  syncAchievements: z.boolean(),
  /** Steam only. While it is false, `showMatches` shows nothing. */
  syncDota2: z.boolean(),
  /** Steam only. Followers see the account on game pages, while they may also open its library. */
  showOnGamePages: z.boolean(),
  createdAt: isoDateTime,
});
export const gamingAccountsPageSchema = pageOf(gamingAccountSchema);

export const startGamingLinkBodySchema = z.object({
  provider: linkableProviderSchema,
  /** This one account's consent, asked again for every link. A boolean with a refinement, not `z.literal(true)`: see the account deletion contract. */
  consent: z.boolean().refine((value) => value, "Accept the linking terms by sending true."),
});
export const gamingLinkAttemptSchema = z.object({
  attemptId: z.string(),
  /** The provider's sign-in page. It returns to `/settings/gaming/callback/{provider}`. */
  authorizeUrl: z.string(),
  expiresAt: isoDateTime,
});

export const completeGamingLinkBodySchema = z.object({
  state: z.string().min(1).max(128),
  /**
   * Every `[key, value]` pair of the return address, repeated keys included, so
   * the server can refuse a repeated one. Pairs rather than a tuple schema, which
   * the native generators cannot express.
   */
  entries: z.array(z.array(z.string().max(4096)).length(2)).max(32),
});

export const updateGamingAccountBodySchema = z
  .object({
    visibility: visibilitySchema.optional(),
    showRanks: z.boolean().optional(),
    showLibrary: z.boolean().optional(),
    showMatches: z.boolean().optional(),
    publicStatsProfile: z.boolean().optional(),
    /** Steam only. True records the consent the owner just gave, false withdraws it. */
    syncAchievements: z.boolean().optional(),
    /** Steam only, under the same rule. False also sets `showMatches` to false. */
    syncDota2: z.boolean().optional(),
    /** Steam only, under the same rule. */
    showOnGamePages: z.boolean().optional(),
  })
  .refine(
    (settings) => Object.values(settings).some((value) => value !== undefined),
    "Send at least one setting.",
  );

export const gamingAccountRemovalSchema = z.object({ removed: z.boolean() });

export const gamingRefreshSchema = z.object({
  status: z.enum(["queued", "running"]),
  nextRefreshAt: isoDateTime,
});

const syncSchema = z.object({
  status: z.enum(["never", "queued", "running", "ok", "failed", "provider_private"]),
  lastSyncedAt: isoDateTime.nullable(),
  nextRefreshAt: isoDateTime.nullable(),
});

/** One game of a Riot account. */
const accountGameSchema = z.object({
  game: riotGameSchema,
  /** Null until the first sync has found where the account plays it. */
  region: z.string().nullable(),
  /** The page's path on stats.mytuums.com, or null while the public profile is off. */
  publicPath: z.string().nullable(),
  sync: syncSchema,
});

/** What FACEIT says of a Counter-Strike 2 player. Its own numbers, never a score of ours. */
const faceitAccountSchema = z.object({
  /** 1 to 10 today. */
  level: z.number().int().nullable(),
  elo: z.number().int().nullable(),
  /** Such as `EU`. */
  region: z.string().nullable(),
  /** Null for somebody who has not finished a match. */
  lifetime: z
    .object({
      matches: z.number().int(),
      winRatePercent: z.number().int(),
      headshotPercent: z.number().int(),
      /** The average, such as 1.34. */
      kdRatio: z.number(),
    })
    .nullable(),
});

/** Dota 2 on a Steam account. Counted over the newest stored matches, and never a rank: Steam gives none. */
const dota2AccountSchema = z.object({
  /** Null until a match is stored. */
  recent: z
    .object({
      /** 1 to 50. */
      matches: z.number().int(),
      wins: z.number().int(),
      /** Totals over `matches`, as `deaths` and `assists`. */
      kills: z.number().int(),
      deaths: z.number().int(),
      assists: z.number().int(),
      /** At most three, most played first. */
      topHeroes: z.array(
        z.object({
          id: z.number().int(),
          name: z.string(),
          matches: z.number().int(),
          wins: z.number().int(),
        }),
      ),
    })
    .nullable(),
  /** The owner's alone, null for anyone else. `provider_private`: Dota 2 hides the matches. */
  sync: syncSchema.nullable(),
});

/**
 * One linked account on a profile. `sync` is null for a Steam account with a hidden library, for a
 * FACEIT one that shows neither its level nor its matches, and for any other provider.
 */
export const userGamingAccountSchema = z.object({
  linkId: z.string(),
  provider: providerSchema,
  displayName: z.string(),
  /** Whether this viewer may open the library. */
  showsLibrary: z.boolean(),
  /** Whether this viewer may read the account's matches: Riot, FACEIT, and Steam while Dota 2 is on. */
  showsMatches: z.boolean(),
  /** Whether this viewer may read `faceit`. FACEIT only, so always false for any other provider. */
  showsLevel: z.boolean(),
  steam: z
    .object({
      gameCount: z.number().int(),
      totalPlaytimeMinutes: z.number().int(),
      /** Null while achievements are off or not counted yet. */
      achievementsUnlocked: z.number().int().nullable(),
    })
    .nullable(),
  /** Null while hidden, before the first sync, and when FACEIT no longer has the player. */
  faceit: faceitAccountSchema.nullable(),
  /** Steam only. Null while Dota 2 is off, hidden from this viewer, or not answered by Gaming. */
  dota2: dota2AccountSchema.nullable(),
  /** The owner's alone: whether `syncDota2` can be turned on for this account now. */
  offersDota2: z.boolean(),
  sync: syncSchema.nullable(),
  /** FACEIT only: the page's path on stats.mytuums.com, or null while the public profile is off. A Riot account has one for each game. */
  publicPath: z.string().nullable(),
  /** Riot only; empty for any other provider and during an outage. */
  games: z.array(accountGameSchema),
});
export const userGamingSchema = z.object({
  /** `unavailable`: the accounts are listed without their synced data. */
  status: z.enum(["ok", "unavailable"]),
  accounts: z.array(userGamingAccountSchema),
});

export const steamLibraryItemSchema = z.object({
  appId: z.number().int(),
  name: z.string(),
  playtimeMinutes: z.number().int(),
  playtime2wMinutes: z.number().int(),
  lastPlayedAt: isoDateTime.nullable(),
  /** Null while achievements are off or not counted yet, and for a game without any. */
  achievements: z.object({ unlocked: z.number().int(), total: z.number().int() }).nullable(),
  /** The game's page on MyTuums, when the catalog has it. */
  game: z.object({ slug: z.string(), coverMediaPath: z.string().nullable() }).nullable(),
});
export const steamLibraryPageSchema = pageOf(steamLibraryItemSchema).extend({ sync: syncSchema });

/** One of the caller's own accounts that has the game. */
const ownGameDataItemSchema = z.object({
  linkId: z.string(),
  provider: providerSchema,
  displayName: z.string(),
  /** Null when the provider has none. 0 can also mean that Steam hides it. */
  playtimeMinutes: z.number().int().nullable(),
  /** Null while achievements are off or not counted yet, and for a game without any. */
  achievements: z.object({ unlocked: z.number().int(), total: z.number().int() }).nullable(),
  /** Riot only, highest first; empty for any other provider and when unranked. */
  ranks: z.array(
    z.object({
      game: riotGameSchema,
      region: z.string(),
      queue: z.string(),
      tier: z.string(),
      division: z.string().nullable(),
      leaguePoints: z.number().int(),
      wins: z.number().int(),
      losses: z.number().int(),
      capturedAt: isoDateTime,
    }),
  ),
  /** FACEIT only, and for Counter-Strike 2 alone. */
  faceit: faceitAccountSchema.nullable(),
});
export const ownGameDataSchema = z.object({
  /** `unavailable`: Gaming did not answer, so there are no items. Ask again later. */
  status: z.enum(["ok", "unavailable"]),
  items: z.array(ownGameDataItemSchema),
});

/** Somebody the caller follows who has the game. Never their Steam name or link ID. */
const followedGamePlayerSchema = z.object({
  user: userCardSchema,
  /** Of the account they played most. 0 can also mean that Steam hides it. */
  playtimeMinutes: z.number().int(),
  /** The same account's. Null while achievements are off or not counted yet, and for a game without any. */
  achievements: z.object({ unlocked: z.number().int(), total: z.number().int() }).nullable(),
});
export const followedGamePlayersSchema = z.object({
  /** `unavailable`: Gaming did not answer, so there are no items. Ask again later. */
  status: z.enum(["ok", "unavailable"]),
  /** At most 12, most played first. */
  items: z.array(followedGamePlayerSchema),
  /** Everyone found, those not in `items` included. */
  total: z.number().int(),
  /** Only the caller's latest follows were checked, so there may be more than `total`. */
  totalIsCapped: z.boolean(),
});

const gamingCursor = z
  .string()
  .max(CURSOR_MAX_ENCODED_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/)
  .optional();

export const steamLibraryQuerySchema = z.object({
  /** Which Steam account, when the profile shows several. The oldest one by default. */
  linkId: z.string().min(1).max(64).optional(),
  /** `achievements` puts the most complete first. It is `playtime` while they are off. */
  sort: z.enum(["playtime", "recent", "name", "achievements"]).default("playtime"),
  q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH).optional(),
  matchedOnly: z
    .stringbool({ truthy: ["true"], falsy: ["false"] })
    .openapi({ type: "boolean" })
    .optional(),
  minPlaytimeMinutes: z.coerce.number().int().min(0).max(2_147_483_647).optional(),
  cursor: gamingCursor,
  limit: z.coerce.number().int().min(1).max(100).default(24),
});

/** `unavailable`: Gaming did not answer, so the page is empty. Ask for the same page again later. */
const matchPageStatus = { status: z.enum(["ok", "unavailable"]) };
const pageQuery = {
  cursor: gamingCursor,
  limit: z.coerce.number().int().min(1).max(50).default(10),
};
const matchPageQuery = { game: riotGameSchema.optional(), ...pageQuery };
export const sharedMatchesQuerySchema = z.object(matchPageQuery);
export const matchesQuerySchema = z.object({
  /** One Riot account of the caller or the profile; all of them by default. */
  linkId: z.string().min(1).max(64).optional(),
  ...matchPageQuery,
});

export const sharedCs2MatchesQuerySchema = z.object(pageQuery);
export const cs2MatchesQuerySchema = z.object({
  /** One FACEIT account of the caller or the profile; all of them by default. */
  linkId: z.string().min(1).max(64).optional(),
  ...pageQuery,
});

export const sharedDota2MatchesQuerySchema = z.object(pageQuery);
export const dota2MatchesQuerySchema = z.object({
  /** One Steam account of the caller or the profile; by default all that have Dota 2 on. */
  linkId: z.string().min(1).max(64).optional(),
  ...pageQuery,
});

/** `linkId` is the account that played it. */
export const recentMatchesPageSchema = pageOf(
  z.object({ linkId: z.string(), card: matchCardSchema }),
).extend(matchPageStatus);

export const sharedMatchesPageSchema = pageOf(
  z.object({
    matchId: z.string(),
    game: riotGameSchema,
    startedAt: isoDateTime,
    sameTeam: z.boolean(),
    viewerCard: matchCardSchema,
    targetCard: matchCardSchema,
  }),
).extend({
  ...matchPageStatus,
  total: z.number().int(),
  /** There are more than `total`. */
  totalIsCapped: z.boolean(),
});

/** `linkId` is the account that played it. */
export const recentCs2MatchesPageSchema = pageOf(
  z.object({ linkId: z.string(), card: cs2MatchCardSchema }),
).extend(matchPageStatus);

export const sharedCs2MatchesPageSchema = pageOf(
  z.object({
    matchId: z.string(),
    finishedAt: isoDateTime,
    /** Null after a draw, when FACEIT's answer does not tell. */
    sameTeam: z.boolean().nullable(),
    viewerCard: cs2MatchCardSchema,
    targetCard: cs2MatchCardSchema,
  }),
).extend({
  ...matchPageStatus,
  total: z.number().int(),
  /** There are more than `total`. */
  totalIsCapped: z.boolean(),
});

/** `linkId` is the account that played it. */
export const recentDota2MatchesPageSchema = pageOf(
  z.object({ linkId: z.string(), card: dota2MatchCardSchema }),
).extend(matchPageStatus);

export const sharedDota2MatchesPageSchema = pageOf(
  z.object({
    matchId: z.string(),
    startedAt: isoDateTime,
    sameTeam: z.boolean(),
    viewerCard: dota2MatchCardSchema,
    targetCard: dota2MatchCardSchema,
  }),
).extend({
  ...matchPageStatus,
  total: z.number().int(),
  /** There are more than `total`. */
  totalIsCapped: z.boolean(),
});

export const createMatchCardBodySchema = z.object({ matchId: z.string().min(1).max(128) });
export const matchCardTokenSchema = z.object({
  /** Send it as `matchCardToken` when creating the post. Only the caller can use it. */
  token: z.string(),
  expiresAt: isoDateTime,
  /** What the post will show. */
  matchCard: postMatchCardSchema,
});

export const createCs2MatchCardBodySchema = z.object({
  /** One map, from `cs2-matches`. The contract's own pattern: Gaming refuses anything else. */
  matchId: z.string().regex(/^[A-Za-z0-9-]{1,64}(?:\.[2-9])?$/),
});
export const cs2MatchCardTokenSchema = z.object({
  /** Send it as `matchCardToken` when creating the post. Only the caller can use it. */
  token: z.string(),
  expiresAt: isoDateTime,
  /** What the post will show. */
  cs2MatchCard: postCs2MatchCardSchema,
});

export const createDota2MatchCardBodySchema = z.object({
  /** From `dota2-matches`. The contract's own pattern: Gaming refuses anything else. */
  matchId: z.string().regex(/^[1-9]\d{0,15}$/),
});
export const dota2MatchCardTokenSchema = z.object({
  /** Send it as `matchCardToken` when creating the post. Only the caller can use it. */
  token: z.string(),
  expiresAt: isoDateTime,
  /** What the post will show. */
  dota2MatchCard: postDota2MatchCardSchema,
});

export const createSteamGameCardBodySchema = z.object({
  /** From the library, `GET /api/v1/users/{username}/steam-library`. */
  appId: z.number().int().min(1).max(2_147_483_647),
});
export const steamGameCardTokenSchema = z.object({
  /** Send it as `steamGameCardToken` when creating the post. Only the caller can use it. */
  token: z.string(),
  expiresAt: isoDateTime,
  /** What the post will show. */
  steamGameCard: postSteamGameCardSchema,
});

const linkIdParam = z.object({ linkId: z.string().min(1).max(64) });
const body = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
  required: true,
});

const readErrors = {
  400: errorResponse("Malformed input (including a NUL character)"),
  401: errorResponse("Not signed in"),
  403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
  429: errorResponse("Rate limited"),
};
const writeErrors = {
  ...readErrors,
  403: errorResponse(
    "Cross-origin write refused, consent/onboarding/ban outstanding, or the account is being deleted",
  ),
  503: errorResponse("Maintenance mode: writes are paused"),
};

/** `GET /api/v1/me/gaming-accounts` — the caller's own links, oldest first. */
export const listGamingAccountsRoute = createRoute({
  operationId: "listGamingAccounts",
  method: "get",
  path: "/api/v1/me/gaming-accounts",
  summary: "List the signed-in user's linked gaming accounts",
  tags: ["gaming"],
  responses: {
    200: jsonResponse(gamingAccountsPageSchema, "Every linked account; there is one page"),
    ...readErrors,
  },
});

/** `POST /api/v1/me/gaming-accounts/link-attempts` — start a sign-in at the provider. */
export const startGamingLinkRoute = createRoute({
  operationId: "startGamingLink",
  method: "post",
  path: "/api/v1/me/gaming-accounts/link-attempts",
  summary: "Start linking a gaming account",
  description:
    "Send the browser to `authorizeUrl`. The attempt works once, for ten minutes, and only in the login that started it.",
  tags: ["gaming"],
  request: { body: body(startGamingLinkBodySchema) },
  responses: {
    201: jsonResponse(gamingLinkAttemptSchema, "Where to sign in"),
    ...writeErrors,
    400: errorResponse(
      "Malformed input, or this provider cannot be linked yet (`PROVIDER_DISABLED`)",
    ),
    503: errorResponse("Gaming is unavailable (`GAMING_UNAVAILABLE`), or writes are paused"),
  },
});

/** `POST /api/v1/me/gaming-accounts/link-completions` — finish the sign-in. */
export const completeGamingLinkRoute = createRoute({
  operationId: "completeGamingLink",
  method: "post",
  path: "/api/v1/me/gaming-accounts/link-completions",
  summary: "Finish linking a gaming account",
  description:
    "Send the return address's `state` and every one of its query pairs. Linking again an account the caller already holds returns the existing link. An attempt is spent by its first completion, whatever the answer.",
  tags: ["gaming"],
  request: { body: body(completeGamingLinkBodySchema) },
  responses: {
    200: jsonResponse(gamingAccountSchema, "The linked account"),
    ...writeErrors,
    400: errorResponse(
      "Malformed input, an unknown, expired or used attempt (`LINK_ATTEMPT_INVALID`), or a refused sign-in (`PROOF_INVALID`)",
    ),
    409: errorResponse(
      "Someone else linked this account (`ALREADY_LINKED`), or the caller has too many (`LINK_LIMIT`)",
    ),
    503: errorResponse(
      "Gaming (`GAMING_UNAVAILABLE`) or the provider (`PROVIDER_UNAVAILABLE`) is unavailable, or writes are paused",
    ),
  },
});

/** `PATCH /api/v1/me/gaming-accounts/{linkId}` — who may see what. */
export const updateGamingAccountRoute = createRoute({
  operationId: "updateGamingAccount",
  method: "patch",
  path: "/api/v1/me/gaming-accounts/{linkId}",
  summary: "Change a linked gaming account's settings",
  description:
    "`syncAchievements: true` is the owner's consent to have their Steam achievement counts read and stored, so ask for it first. `false` hides the counts at once and has them deleted within minutes. `syncDota2: true` is likewise the consent to have their Dota 2 matches read and stored; `false` removes them from their posts and turns `showMatches` off at once, and has them deleted within minutes. Offer it only while `offersDota2` says so, or to turn it off. `showOnGamePages: true` is likewise the consent to be shown to followers on the pages of their games, which also needs `showLibrary`; `false` hides them at once.",
  tags: ["gaming"],
  request: { params: linkIdParam, body: body(updateGamingAccountBodySchema) },
  responses: {
    200: jsonResponse(gamingAccountSchema, "The account with its new settings"),
    ...writeErrors,
    400: errorResponse(
      "Malformed input, or `syncAchievements`, `syncDota2` or `showOnGamePages` for an account that is not Steam's",
    ),
    404: errorResponse("No such linked account"),
  },
});

/** `DELETE /api/v1/me/gaming-accounts/{linkId}` — unlink, repeat-safe. */
export const removeGamingAccountRoute = createRoute({
  operationId: "removeGamingAccount",
  method: "delete",
  path: "/api/v1/me/gaming-accounts/{linkId}",
  summary: "Unlink a gaming account and delete its synced data",
  tags: ["gaming"],
  request: { params: linkIdParam },
  responses: {
    200: jsonResponse(gamingAccountRemovalSchema, "`removed` is false when nothing was linked"),
    ...writeErrors,
  },
});

/** `POST /api/v1/me/gaming-accounts/{linkId}/refreshes` — sync now. */
export const refreshGamingAccountRoute = createRoute({
  operationId: "refreshGamingAccount",
  method: "post",
  path: "/api/v1/me/gaming-accounts/{linkId}/refreshes",
  summary: "Ask for a linked gaming account to be synced now",
  tags: ["gaming"],
  request: { params: linkIdParam },
  responses: {
    202: jsonResponse(gamingRefreshSchema, "The sync is queued or already running"),
    ...writeErrors,
    404: errorResponse("No such linked account"),
    429: errorResponse(
      "Refreshed recently (`REFRESH_COOLDOWN`, with `retryAfterSeconds`), or rate limited",
    ),
    503: errorResponse("Gaming is unavailable (`GAMING_UNAVAILABLE`), or writes are paused"),
  },
});

/** `GET /api/v1/me/gaming-accounts/matches` — what the composer picks a match from. */
export const ownMatchesRoute = createRoute({
  operationId: "listOwnMatches",
  method: "get",
  path: "/api/v1/me/gaming-accounts/matches",
  summary: "The signed-in user's recent Riot matches",
  description: "Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: { query: matchesQuerySchema },
  responses: {
    200: jsonResponse(recentMatchesPageSchema, "One page, newest first; empty without a Riot link"),
    ...readErrors,
  },
});

/** `GET /api/v1/me/gaming-accounts/cs2-matches` — the same for CS2. */
export const ownCs2MatchesRoute = createRoute({
  operationId: "listOwnCs2Matches",
  method: "get",
  path: "/api/v1/me/gaming-accounts/cs2-matches",
  summary: "The signed-in user's recent CS2 matches on FACEIT",
  description: "Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: { query: cs2MatchesQuerySchema },
  responses: {
    200: jsonResponse(
      recentCs2MatchesPageSchema,
      "One page, newest first; empty without a FACEIT link",
    ),
    ...readErrors,
  },
});

/** `GET /api/v1/me/gaming-accounts/dota2-matches` — the same for Dota 2. */
export const ownDota2MatchesRoute = createRoute({
  operationId: "listOwnDota2Matches",
  method: "get",
  path: "/api/v1/me/gaming-accounts/dota2-matches",
  summary: "The signed-in user's recent Dota 2 matches on Steam",
  description:
    "Ranked and unranked matches of the last 13 months. Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: { query: dota2MatchesQuerySchema },
  responses: {
    200: jsonResponse(
      recentDota2MatchesPageSchema,
      "One page, newest first; empty without a Steam link that has `syncDota2` on",
    ),
    ...readErrors,
  },
});

/** `GET /api/v1/me/gaming-accounts/games/{slug}` — what a game's page shows its reader alone. */
export const ownGameDataRoute = createRoute({
  operationId: "getOwnGameData",
  method: "get",
  path: "/api/v1/me/gaming-accounts/games/{slug}",
  summary: "What the signed-in user's linked accounts hold of one game",
  description: "Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: {
    params: z.object({ slug: z.string().trim().min(1).max(GAME_SLUG_MAX_LENGTH) }),
  },
  responses: {
    200: jsonResponse(
      ownGameDataSchema,
      "One item for each linked Steam account that has the game and, for Counter-Strike 2, for each FACEIT account with a level or a match, oldest link first",
    ),
    ...readErrors,
    404: errorResponse("No such game"),
  },
});

/** `GET /api/v1/me/following/games/{slug}` — who the caller follows that has a game. */
export const followedGamePlayersRoute = createRoute({
  operationId: "getFollowedGamePlayers",
  method: "get",
  path: "/api/v1/me/following/games/{slug}",
  summary: "The people the signed-in user follows who own one game",
  description:
    "Only people who agreed to appear on game pages and share that Steam library with the caller. Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: {
    params: z.object({ slug: z.string().trim().min(1).max(GAME_SLUG_MAX_LENGTH) }),
  },
  responses: {
    200: jsonResponse(followedGamePlayersSchema, "One item for each person, most played first"),
    ...readErrors,
    404: errorResponse("No such game"),
  },
});

/** `POST /api/v1/me/gaming-accounts/{linkId}/match-cards` — a match to put in a post. */
export const createMatchCardRoute = createRoute({
  operationId: "createMatchCard",
  method: "post",
  path: "/api/v1/me/gaming-accounts/{linkId}/match-cards",
  summary: "Get one of the signed-in user's matches ready to post",
  description:
    "Answers the card and a signed token for `createPost`, valid for ten minutes. Nothing is stored until the post is created.",
  tags: ["gaming"],
  request: { params: linkIdParam, body: body(createMatchCardBodySchema) },
  responses: {
    201: jsonResponse(matchCardTokenSchema, "The card and its token"),
    ...writeErrors,
    404: errorResponse("No such linked Riot account, or no such match"),
    503: errorResponse("Gaming is unavailable (`GAMING_UNAVAILABLE`), or writes are paused"),
  },
});

/** `POST /api/v1/me/gaming-accounts/{linkId}/cs2-match-cards` — a CS2 match to put in a post. */
export const createCs2MatchCardRoute = createRoute({
  operationId: "createCs2MatchCard",
  method: "post",
  path: "/api/v1/me/gaming-accounts/{linkId}/cs2-match-cards",
  summary: "Get one of the signed-in user's CS2 matches ready to post",
  description:
    "Answers the card and a signed token for `createPost`, valid for ten minutes. Nothing is stored until the post is created.",
  tags: ["gaming"],
  request: { params: linkIdParam, body: body(createCs2MatchCardBodySchema) },
  responses: {
    201: jsonResponse(cs2MatchCardTokenSchema, "The card and its token"),
    ...writeErrors,
    404: errorResponse("No such linked FACEIT account, or no such match"),
    503: errorResponse("Gaming is unavailable (`GAMING_UNAVAILABLE`), or writes are paused"),
  },
});

/** `POST /api/v1/me/gaming-accounts/{linkId}/dota2-match-cards` — a Dota 2 match to put in a post. */
export const createDota2MatchCardRoute = createRoute({
  operationId: "createDota2MatchCard",
  method: "post",
  path: "/api/v1/me/gaming-accounts/{linkId}/dota2-match-cards",
  summary: "Get one of the signed-in user's Dota 2 matches ready to post",
  description:
    "Answers the card and a signed token for `createPost`, valid for ten minutes. Nothing is stored until the post is created.",
  tags: ["gaming"],
  request: { params: linkIdParam, body: body(createDota2MatchCardBodySchema) },
  responses: {
    201: jsonResponse(dota2MatchCardTokenSchema, "The card and its token"),
    ...writeErrors,
    404: errorResponse("No such linked Steam account with `syncDota2` on, or no such match"),
    503: errorResponse("Gaming is unavailable (`GAMING_UNAVAILABLE`), or writes are paused"),
  },
});

/** `POST /api/v1/me/gaming-accounts/{linkId}/steam-game-cards` — a Steam game to put in a post. */
export const createSteamGameCardRoute = createRoute({
  operationId: "createSteamGameCard",
  method: "post",
  path: "/api/v1/me/gaming-accounts/{linkId}/steam-game-cards",
  summary: "Get one of the signed-in user's Steam games ready to post",
  description:
    "Choosing a game is the owner's consent to show it, its play time and, while `syncAchievements` is on, its achievement counts to everyone who can see the post, so show the consent text before this call. Answers the card and a signed token for `createPost`, valid for ten minutes. Nothing is stored until the post is created.",
  tags: ["gaming"],
  request: { params: linkIdParam, body: body(createSteamGameCardBodySchema) },
  responses: {
    201: jsonResponse(steamGameCardTokenSchema, "The card and its token"),
    ...writeErrors,
    404: errorResponse("No such linked Steam account, or no such game in its library"),
    503: errorResponse("Gaming is unavailable (`GAMING_UNAVAILABLE`), or writes are paused"),
  },
});

/** `GET /api/v1/users/{username}/gaming` — a profile's gaming cards. */
export const userGamingRoute = createRoute({
  operationId: "getUserGaming",
  method: "get",
  path: "/api/v1/users/{username}/gaming",
  summary: "The gaming accounts a profile shows the caller",
  description: "Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: { params: usernameParam },
  responses: {
    200: jsonResponse(userGamingSchema, "The accounts this viewer may see"),
    ...readErrors,
    404: errorResponse("No such user, or hidden"),
  },
});

/** `GET /api/v1/users/{username}/steam-library` — one page of a Steam library. */
export const userSteamLibraryRoute = createRoute({
  operationId: "getUserSteamLibrary",
  method: "get",
  path: "/api/v1/users/{username}/steam-library",
  summary: "The Steam library a profile shows the caller",
  tags: ["gaming"],
  request: { params: usernameParam, query: steamLibraryQuerySchema },
  responses: {
    200: jsonResponse(steamLibraryPageSchema, "One page of games"),
    ...readErrors,
    404: errorResponse("No such user, or no library this viewer may see"),
    503: errorResponse("Gaming is unavailable (`GAMING_UNAVAILABLE`)"),
  },
});

/** `GET /api/v1/users/{username}/matches` — a profile's recent Riot matches. */
export const userMatchesRoute = createRoute({
  operationId: "getUserMatches",
  method: "get",
  path: "/api/v1/users/{username}/matches",
  summary: "The recent Riot matches a profile shows the caller",
  description: "Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: { params: usernameParam, query: matchesQuerySchema },
  responses: {
    200: jsonResponse(
      recentMatchesPageSchema,
      "One page, newest first; empty when no match is shown to this viewer",
    ),
    ...readErrors,
    404: errorResponse("No such user, or hidden"),
  },
});

/** `GET /api/v1/users/{username}/shared-matches` — matches both people were in. */
export const sharedMatchesRoute = createRoute({
  operationId: "getSharedMatches",
  method: "get",
  path: "/api/v1/users/{username}/shared-matches",
  summary: "The Riot matches the caller and a profile's owner were both in",
  description: "Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: { params: usernameParam, query: sharedMatchesQuerySchema },
  responses: {
    200: jsonResponse(
      sharedMatchesPageSchema,
      "One page, newest first; empty on the caller's own profile, without a Riot account of the caller, and when no match is shown to them",
    ),
    ...readErrors,
    404: errorResponse("No such user, or hidden"),
  },
});

/** `GET /api/v1/users/{username}/gaming/cs2-matches` — a profile's recent CS2 matches. */
export const userCs2MatchesRoute = createRoute({
  operationId: "getUserCs2Matches",
  method: "get",
  path: "/api/v1/users/{username}/gaming/cs2-matches",
  summary: "The recent CS2 matches a profile shows the caller",
  description: "Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: { params: usernameParam, query: cs2MatchesQuerySchema },
  responses: {
    200: jsonResponse(
      recentCs2MatchesPageSchema,
      "One page, newest first; empty when no match is shown to this viewer",
    ),
    ...readErrors,
    404: errorResponse("No such user, or hidden"),
  },
});

/** `GET /api/v1/users/{username}/gaming/shared-cs2-matches` — CS2 matches both people were in. */
export const sharedCs2MatchesRoute = createRoute({
  operationId: "getSharedCs2Matches",
  method: "get",
  path: "/api/v1/users/{username}/gaming/shared-cs2-matches",
  summary: "The CS2 matches the caller and a profile's owner were both in",
  description: "Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: { params: usernameParam, query: sharedCs2MatchesQuerySchema },
  responses: {
    200: jsonResponse(
      sharedCs2MatchesPageSchema,
      "One page, newest first; empty on the caller's own profile, without a FACEIT account of the caller, and when no match is shown to them",
    ),
    ...readErrors,
    404: errorResponse("No such user, or hidden"),
  },
});

/** `GET /api/v1/users/{username}/gaming/dota2-matches` — a profile's recent Dota 2 matches. */
export const userDota2MatchesRoute = createRoute({
  operationId: "getUserDota2Matches",
  method: "get",
  path: "/api/v1/users/{username}/gaming/dota2-matches",
  summary: "The recent Dota 2 matches a profile shows the caller",
  description: "Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: { params: usernameParam, query: dota2MatchesQuerySchema },
  responses: {
    200: jsonResponse(
      recentDota2MatchesPageSchema,
      "One page, newest first; empty when no match is shown to this viewer",
    ),
    ...readErrors,
    404: errorResponse("No such user, or hidden"),
  },
});

/** `GET /api/v1/users/{username}/gaming/shared-dota2-matches` — Dota 2 matches both people were in. */
export const sharedDota2MatchesRoute = createRoute({
  operationId: "getSharedDota2Matches",
  method: "get",
  path: "/api/v1/users/{username}/gaming/shared-dota2-matches",
  summary: "The Dota 2 matches the caller and a profile's owner were both in",
  description: "Answers 200 with `status: unavailable` during a Gaming outage.",
  tags: ["gaming"],
  request: { params: usernameParam, query: sharedDota2MatchesQuerySchema },
  responses: {
    200: jsonResponse(
      sharedDota2MatchesPageSchema,
      "One page, newest first; empty on the caller's own profile, without a Steam account of the caller that has `syncDota2` on, and when no match is shown to them",
    ),
    ...readErrors,
    404: errorResponse("No such user, or hidden"),
  },
});

export const gamingRoutes = [
  listGamingAccountsRoute,
  startGamingLinkRoute,
  completeGamingLinkRoute,
  // Before `/{linkId}`, which it would otherwise read as.
  ownCs2MatchesRoute,
  ownDota2MatchesRoute,
  updateGamingAccountRoute,
  removeGamingAccountRoute,
  refreshGamingAccountRoute,
  userGamingRoute,
  userSteamLibraryRoute,
  ownMatchesRoute,
  ownGameDataRoute,
  followedGamePlayersRoute,
  createMatchCardRoute,
  createCs2MatchCardRoute,
  createDota2MatchCardRoute,
  createSteamGameCardRoute,
  userMatchesRoute,
  sharedMatchesRoute,
  userCs2MatchesRoute,
  sharedCs2MatchesRoute,
  userDota2MatchesRoute,
  sharedDota2MatchesRoute,
] as const;
