import * as z from "zod";
import { matchCardDtoSchema, rankDtoSchema, riotGameSchema, syncDtoSchema } from "./dto.js";
import { opaqueIdSchema, rpcMethod, rpcResultSchema, type Call, type RpcSignature } from "./rpc.js";
import { regionSchema } from "./url.js";

export const healthResultSchema = rpcResultSchema(z.object({ status: z.literal("ok") }));

const cacheKeyFields = {
  /** Both belong in the page's cache key, so an opt-out takes effect at once. */
  rev: z.int().min(1),
  privacyEpoch: z.int().nonnegative(),
};

export const profilePageDtoSchema = z.object({
  game: riotGameSchema,
  region: regionSchema,
  gameName: z.string(),
  tagLine: z.string(),
  ranks: z.array(rankDtoSchema),
  recentMatches: z.array(matchCardDtoSchema),
  sync: syncDtoSchema,
});
export type ProfilePageDto = z.infer<typeof profilePageDtoSchema>;

/**
 * Phase 1B. Unknown, un-opted-in, paused and opted-out profiles all answer the same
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
    z.object({ accountId: opaqueIdSchema, game: riotGameSchema }),
    z.discriminatedUnion("status", [
      z.object({ status: z.literal("ok"), ...cacheKeyFields, data: profilePageDtoSchema }),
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
