import { eq } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { game } from "@my-tuums/db/schema";
import { mediaVariantPath } from "./constants.js";

/**
 * The Postgres twin of `../public-game-head.ts`: the crawler-facing head of
 * one public game page. The 68/160 bounds and the ellipsis mirror the web
 * app, and null still means only "no such slug".
 */
const TITLE_MAX_LENGTH = 68;
const DESCRIPTION_MAX_LENGTH = 160;

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1).trimEnd()}…` : value;
}

export async function publicGameHead(
  db: Pick<PgDatabase, "select">,
  slug: string,
): Promise<PublicGameHead | null> {
  if (slug.includes("\u0000")) return null;
  const [row] = await db
    .select({ name: game.name, summary: game.summary, coverMediaPath: game.coverMediaPath })
    .from(game)
    .where(eq(game.slug, slug))
    .limit(1);

  if (!row) return null;

  const collapsed = row.summary?.replace(/\s+/gu, " ").trim() ?? "";
  return {
    title: truncate(row.name, TITLE_MAX_LENGTH),
    description: collapsed
      ? truncate(collapsed, DESCRIPTION_MAX_LENGTH)
      : `${row.name} on MyTuums — the social media, for gamers.`,
    imagePath: row.coverMediaPath ? mediaVariantPath(row.coverMediaPath, 640) : null,
  };
}

export interface PublicGameHead {
  /** The game's name — what the `<title>` and og:title are built from. */
  title: string;
  /** The meta/og:description text. */
  description: string;
  /** The cover's `/media/…` path at og-image width, or null when it has none. */
  imagePath: string | null;
}
