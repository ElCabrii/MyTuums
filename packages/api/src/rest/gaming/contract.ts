import { createRoute, z } from "@hono/zod-openapi";
import { CURSOR_MAX_ENCODED_LENGTH, SEARCH_QUERY_MAX_LENGTH } from "../../constants.js";
import { errorResponse, isoDateTime, jsonResponse, pageOf, usernameParam } from "../schema.js";

/**
 * Linked gaming accounts. A person links an account by signing in at the
 * provider; the private MyTuums-Gaming service checks that sign-in and keeps the
 * synced data. An error's specific cause is `details.reason`.
 */

/** Riot accounts come later; the names are already in the contract with Gaming. */
const providerSchema = z.enum(["steam", "riot"]);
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
  createdAt: isoDateTime,
});
export const gamingAccountsPageSchema = pageOf(gamingAccountSchema);

export const startGamingLinkBodySchema = z.object({
  provider: z.enum(["steam"]),
  /** A boolean with a refinement, not `z.literal(true)`: see the account deletion contract. */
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
  entries: z.array(z.array(z.string().max(2048)).length(2)).max(32),
});

export const updateGamingAccountBodySchema = z
  .object({
    visibility: visibilitySchema.optional(),
    showRanks: z.boolean().optional(),
    showLibrary: z.boolean().optional(),
    showMatches: z.boolean().optional(),
    publicStatsProfile: z.boolean().optional(),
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

/** One linked account on a profile. `steam` and `sync` are null when the library is hidden. */
export const userGamingAccountSchema = z.object({
  linkId: z.string(),
  provider: providerSchema,
  displayName: z.string(),
  /** Whether this viewer may open the library. */
  showsLibrary: z.boolean(),
  steam: z
    .object({ gameCount: z.number().int(), totalPlaytimeMinutes: z.number().int() })
    .nullable(),
  sync: syncSchema.nullable(),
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
  /** The game's page on MyTuums, when the catalog has it. */
  game: z.object({ slug: z.string(), coverMediaPath: z.string().nullable() }).nullable(),
});
export const steamLibraryPageSchema = pageOf(steamLibraryItemSchema).extend({ sync: syncSchema });

export const steamLibraryQuerySchema = z.object({
  /** Which Steam account, when the profile shows several. The oldest one by default. */
  linkId: z.string().min(1).max(64).optional(),
  sort: z.enum(["playtime", "recent", "name"]).default("playtime"),
  q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH).optional(),
  matchedOnly: z
    .stringbool({ truthy: ["true"], falsy: ["false"] })
    .openapi({ type: "boolean" })
    .optional(),
  minPlaytimeMinutes: z.coerce.number().int().min(0).max(2_147_483_647).optional(),
  cursor: z
    .string()
    .max(CURSOR_MAX_ENCODED_LENGTH)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(24),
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
  tags: ["gaming"],
  request: { params: linkIdParam, body: body(updateGamingAccountBodySchema) },
  responses: {
    200: jsonResponse(gamingAccountSchema, "The account with its new settings"),
    ...writeErrors,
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

export const gamingRoutes = [
  listGamingAccountsRoute,
  startGamingLinkRoute,
  completeGamingLinkRoute,
  updateGamingAccountRoute,
  removeGamingAccountRoute,
  refreshGamingAccountRoute,
  userGamingRoute,
  userSteamLibraryRoute,
] as const;
