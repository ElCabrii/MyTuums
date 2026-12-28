import { z } from "@hono/zod-openapi";
import type { PostSteamGameCard } from "../steam-game-card.js";
import { isoDateTime } from "./schema.js";

/** The Steam game a post shows: a copy. Only its counts can go, when achievements are turned off. */
export const postSteamGameCardSchema = z.object({
  appId: z.number().int(),
  name: z.string(),
  /** 0 can also mean that Steam hides it. */
  playtimeMinutes: z.number().int(),
  /** Null when the owner has achievements off, and for a game without any. */
  achievements: z.object({ unlocked: z.number().int(), total: z.number().int() }).nullable(),
  /** When the data was read from Steam. */
  capturedAt: isoDateTime,
  /** The game's page on MyTuums, when the catalog has it. */
  game: z.object({ slug: z.string(), coverMediaPath: z.string().nullable() }).nullable(),
});

/** The link, the consent and the Steam name stay inside: a post does not say which account it came from. */
export function wirePostSteamGameCard(card: PostSteamGameCard) {
  return {
    appId: card.appId,
    name: card.name,
    playtimeMinutes: card.playtimeMinutes,
    achievements: card.achievements && {
      unlocked: card.achievements.unlocked,
      total: card.achievements.total,
    },
    capturedAt: card.capturedAt,
    game: card.game && { slug: card.game.slug, coverMediaPath: card.game.coverMediaPath },
  };
}
