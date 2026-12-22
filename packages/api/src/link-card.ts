import { eq, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { linkCard } from "@my-tuums/db/schema";
import {
  LINK_CARD_HTML_MAX_BYTES,
  LINK_CARD_IMAGE_MAX_BYTES,
  LINK_CARD_REFRESH_MS,
  LINK_CARD_RETRY_MS,
  LINK_CARD_SITE_NAME_MAX_LENGTH,
  type AllowedImageType,
} from "./constants.js";
import { mediaPathFor } from "./image.js";
import {
  guardedLinkFetch,
  parseOpenGraphMetadata,
  truncateCardField,
  type LinkFetchTransport,
} from "./link-card-http.js";
import type { ObjectStorage } from "./object-storage.js";
import { acceptPostImage, sniffImageType } from "./post-image.js";
import { beginMediaUpload, cleanupMediaIntents } from "./media-intents.js";
import { withTransactionRetry } from "./transactions.js";

/**
 * The Postgres cache half of `../link-card.ts`. The wire rules — the SSRF
 * guard, the size/time caps, the Open Graph parser — stay in the shared
 * modules; this module only decides when they run.
 *
 * One upsert decides a fetch: the insert takes the upload intent only while it
 * is live, and the conflict update refuses a purged row. A purge therefore
 * always wins over a fetch that started earlier, and a replaced image is
 * queued by the `link_card_media_replaced` trigger for cleanup.
 */

export interface LinkCardDeps {
  db: PgDatabase;
  storage: Pick<ObjectStorage, "put" | "remove"> | null;
  linkTransport: LinkFetchTransport;
}

const timestamp = sql`date_trunc('milliseconds', clock_timestamp())`;

/** The Postgres cache read of `../link-card.ts`: fresh or stale, a purged URL is null. */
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

function isHtmlContentType(contentType: string): boolean {
  return contentType === "text/html" || contentType === "application/xhtml+xml";
}

/**
 * Fetches a card's lead image and validates it from its bytes, or `null` when
 * there is nothing safe to store. The bytes are stored under our own
 * `/media/` key, never hot-linked from the target.
 */
async function fetchCardImage(
  imageUrl: string,
  transport: LinkFetchTransport,
  storage: Pick<ObjectStorage, "put"> | null,
  timeoutMs: number | undefined,
): Promise<{ key: string; bytes: Uint8Array; type: AllowedImageType } | null | "unavailable"> {
  if (!storage) return null;

  let url: URL;
  try {
    url = new URL(imageUrl);
  } catch {
    return null;
  }

  const result = await guardedLinkFetch(url, {
    transport,
    timeoutMs,
    maxBytes: LINK_CARD_IMAGE_MAX_BYTES,
    acceptContentType: (contentType) => contentType.startsWith("image/"),
  });
  if (!result.ok) return result.reason === "unavailable" ? "unavailable" : null;

  const sniffed = sniffImageType(result.bytes);
  if (!sniffed) return null;
  const verdict = acceptPostImage(result.bytes, sniffed);
  if (!verdict.ok || !verdict.type) return null;

  return {
    key: linkCardImageObjectKey(crypto.randomUUID(), verdict.type),
    bytes: result.bytes,
    type: verdict.type,
  };
}

/** One attempt at the HTML fetch + parse. `null` metadata = no card this time. */
async function fetchCardMetadata(
  url: string,
  transport: LinkFetchTransport,
  timeoutMs: number | undefined,
): Promise<
  { metadata: ReturnType<typeof parseOpenGraphMetadata>; finalUrl: URL } | null | "unavailable"
> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }

  const result = await guardedLinkFetch(target, {
    transport,
    timeoutMs,
    maxBytes: LINK_CARD_HTML_MAX_BYTES,
    acceptContentType: isHtmlContentType,
  });
  if (!result.ok) return result.reason === "unavailable" ? "unavailable" : null;

  const html = new TextDecoder().decode(result.bytes);
  return { metadata: parseOpenGraphMetadata(html, result.finalUrl), finalUrl: result.finalUrl };
}

function cardView(row: typeof linkCard.$inferSelect): LinkCardView | null {
  if (row.purgedAt || !row.title || !row.domain) return null;
  return {
    url: row.url,
    domain: row.domain,
    title: row.title,
    description: row.description,
    imageUrl: row.imageMediaPath,
  };
}

/**
 * Resolves the card for one URL through the cache. Only a signed-in member
 * fetches (`fetchOnMiss` false serves the cache only); an anonymous reader
 * gets what is stored, stale or not, and never dials out.
 */
export async function resolveLinkCard(
  deps: LinkCardDeps,
  rawUrl: string,
  options: { timeoutMs?: number; fetchOnMiss?: boolean } = {},
): Promise<LinkCardView | null> {
  const url = normalizeCardUrl(rawUrl);
  if (url === null) return null;
  const { db, storage, linkTransport } = deps;

  const [cached] = await db.select().from(linkCard).where(eq(linkCard.url, url)).limit(1);
  // A purged URL never unfurls again — the row is a moderation decision.
  if (cached?.purgedAt) return null;
  if (cached && Date.now() - cached.fetchedAt.getTime() < LINK_CARD_REFRESH_MS) {
    return cardView(cached);
  }
  if (options.fetchOnMiss === false) return cached ? cardView(cached) : null;

  const fetched = await fetchCardMetadata(url, linkTransport, options.timeoutMs);
  if (fetched === "unavailable") return retryLinkCardSoon(db, url, cached);
  const metadata = fetched?.metadata ?? null;

  // A revalidation that failed with a card already stored: keep serving the
  // stored card, and reset only its age.
  if (!metadata && cached?.title && cached.domain) {
    const [current] = await db
      .update(linkCard)
      .set({ fetchedAt: timestamp })
      .where(sql`${linkCard.url} = ${url} and ${linkCard.purgedAt} is null`)
      .returning();
    return current ? cardView(current) : null;
  }

  const image = metadata?.imageUrl
    ? await fetchCardImage(metadata.imageUrl, linkTransport, storage, options.timeoutMs)
    : null;
  // No lead image because our service failed (not the target) must not replace
  // a saved card that has one: keep the row and retry soon.
  if (image === "unavailable") return retryLinkCardSoon(db, url, cached);
  let imageMediaPath: string | null = null;

  const card = fetched?.metadata
    ? {
        domain:
          fetched.metadata.siteName ??
          truncateCardField(fetched.finalUrl.hostname, LINK_CARD_SITE_NAME_MAX_LENGTH),
        title: fetched.metadata.title,
        description: fetched.metadata.description,
      }
    : { domain: null, title: null, description: null };

  const scope = `link:${url}`;
  let uploadId: string | null = null;
  if (image && storage) {
    const path = mediaPathFor(image.key);
    uploadId = await beginMediaUpload(db, scope, [path]);
    try {
      await storage.put(image.key, image.bytes, image.type);
      imageMediaPath = path;
    } catch {
      // Keep the intent for recovery even if PUT committed before its error.
      // Our storage failed, not the target: a saved image is not given up for it.
      if (cached?.imageMediaPath) return retryLinkCardSoon(db, url, cached);
    }
  }

  const [current] = await withTransactionRetry(() =>
    db.transaction(async (tx) => {
      // Cleanup skips a locked upload, so it cannot take the image while the card is saved.
      let live = true;
      if (imageMediaPath && uploadId) {
        const upload = await tx.execute(sql`
          select id from media_intent
          where id = ${uploadId} and kind = 'upload' and ready_at > ${timestamp}
          for update`);
        live = upload.rows.length === 1;
      }
      await tx.execute(sql`
        insert into link_card
          (id, url, domain, title, description, image_media_path, fetched_at,
           purged_at, purged_by, purged_reason)
        select ${crypto.randomUUID()}, ${url}, ${card.domain}, ${card.title},
          ${card.description}, ${imageMediaPath}, ${timestamp}, null, null, null
        where ${live}
        on conflict (url) do update set
          domain = excluded.domain,
          title = excluded.title,
          description = excluded.description,
          image_media_path = excluded.image_media_path,
          fetched_at = excluded.fetched_at
        where link_card.purged_at is null`);
      await tx.execute(sql`
        delete from media_intent
        where id = ${uploadId ?? ""} and ${
          imageMediaPath === null
            ? sql`false`
            : sql`exists (
          select 1 from link_card where url = ${url}
            and image_media_path = ${imageMediaPath} and purged_at is null)`
        }`);
      return tx.select().from(linkCard).where(eq(linkCard.url, url)).limit(1);
    }),
  );

  if (storage) {
    await cleanupMediaIntents(db, storage, scope).catch(() => {
      console.error({ event: "link_card_cleanup_deferred" });
    });
  }
  // Return the committed row, including a purge that won during the fetch.
  return current ? cardView(current) : null;
}

type CachedCard = typeof linkCard.$inferSelect;

/**
 * Our link service (not the target) was busy or down. Nothing about the link
 * is learned, so nothing is saved but a short wait: a stored row keeps every
 * field and only its age moves, a first miss gets an empty row; both are stale
 * again in `LINK_CARD_RETRY_MS`. A purged row is left alone by the UPDATE's own
 * condition, and the insert never overwrites a concurrent card or purge.
 */
async function retryLinkCardSoon(
  db: PgDatabase,
  url: string,
  cached: CachedCard | undefined,
): Promise<LinkCardView | null> {
  const staleSoon = sql`${timestamp} - ${LINK_CARD_REFRESH_MS - LINK_CARD_RETRY_MS} * interval '1 millisecond'`;
  if (!cached) {
    await withTransactionRetry(() =>
      db
        .insert(linkCard)
        .values({ id: crypto.randomUUID(), url, fetchedAt: staleSoon })
        .onConflictDoNothing(),
    );
    return null;
  }
  const [current] = await withTransactionRetry(() =>
    db
      .update(linkCard)
      .set({ fetchedAt: staleSoon })
      .where(sql`${linkCard.url} = ${url} and ${linkCard.purgedAt} is null`)
      .returning(),
  );
  return current ? cardView(current) : null;
}

/** The card as the API returns it. `imageUrl` is a `/media/` path, never the target's own URL. */
export interface LinkCardView {
  url: string;
  domain: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
}

const IMAGE_EXTENSION = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
} satisfies Record<AllowedImageType, string>;

/** A fresh, unguessable key under which one card's lead image is stored. */
export function linkCardImageObjectKey(id: string, type: AllowedImageType): string {
  return `link-cards/${id}.${IMAGE_EXTENSION[type]}`;
}

/**
 * `/media/link-cards/*` authorization: any viewer, signed in or not.
 *
 * The image is public web content this app mirrored into its private bucket
 * precisely so it is never hot-linked from the target; there is no per-viewer
 * decision to make. Anonymous callers reach it through the public post
 * permalink (0.4.0), which renders the same cards a signed-in feed does.
 */
export function canViewLinkCardMedia(): Promise<boolean> {
  return Promise.resolve(true);
}

/**
 * Normalizes a card target: absolute, http(s), fragment dropped. Returns
 * `null` for anything else — the caller treats that as "no card", mirroring
 * the client's own scheme rule (`linked-text.tsx` never links anything else).
 */
export function normalizeCardUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  // The fragment never changes what the server returns, and two authors
  // pasting the same page with different anchors describe the same card.
  parsed.hash = "";
  return parsed.toString();
}
