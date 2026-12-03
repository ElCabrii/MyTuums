import { eq } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { linkCard } from "@my-tuums/db/pg/schema";
import { normalizeCardUrl, type LinkCardView } from "../link-card.js";

/**
 * The Postgres cache read of `../link-card.ts`. Only the stored-card half is
 * ported: the outbound fetch and the write path still belong to the link-card
 * part. An anonymous reader and a signed-in cache hit both get this answer;
 * a miss or a purged URL is null.
 */
export async function readCachedLinkCard(
  db: Pick<PgDatabase, "select">,
  rawUrl: string,
): Promise<LinkCardView | null> {
  const url = normalizeCardUrl(rawUrl);
  if (url === null) return null;

  const [row] = await db.select().from(linkCard).where(eq(linkCard.url, url)).limit(1);
  if (!row || row.purgedAt || !row.title || !row.domain) return null;
  return {
    url: row.url,
    domain: row.domain,
    title: row.title,
    description: row.description,
    imageUrl: row.imageMediaPath,
  };
}
