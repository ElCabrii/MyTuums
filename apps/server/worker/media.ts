import {
  parseMediaVariantKey,
  LARGE_BODY_MAX_BYTES,
  SERVED_AUDIO_TYPES,
} from "@my-tuums/api/constants";
import { isAllowedImageType, isSafeObjectKey } from "@my-tuums/api/image";

/**
 * What this route may stream back byte-for-byte: the image types (which also
 * feed the variant generator) plus the voice-note audio containers (issue
 * #408) — audio never derives variants and is served exactly as stored. The
 * list is closed; a new stored format extends it in constants together with
 * the upload validator.
 */
function isDeliverableContentType(contentType: string): boolean {
  return isAllowedImageType(contentType) || isAudioType(contentType);
}

function isAudioType(contentType: string | undefined): contentType is string {
  return SERVED_AUDIO_TYPES.some((type) => type === contentType);
}

/** One satisfiable `bytes=` range. Null means ignore the header and send the whole file. */
function parseRange(
  header: string,
  size: number,
): { offset: number; length: number } | "unsatisfiable" | null {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/i.exec(header.trim()) ?? [];
  if (!first && !last) return null;
  if (first && last && Number(last) < Number(first)) return null;
  const offset = first ? Number(first) : Math.max(0, size - Number(last));
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
  return offset <= end ? { offset, length: end - offset + 1 } : "unsatisfiable";
}

/** Schedules background work on the request's execution context (issue #405). */
export type WaitUntil = (promise: Promise<unknown>) => void;

export type MediaCacheEvent =
  | { event: "media_cache_hit" }
  | { event: "media_cache_miss" }
  | { event: "media_cache_population_failed" }
  | { event: "image_transform_failed" };

interface MediaDependencies {
  bucket: R2Bucket;
  images: Pick<ImagesBinding, "input">;
  authorize(key: string, viewerId: string | null): Promise<boolean>;
  observe(event: MediaCacheEvent): void;
}

async function imageBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > LARGE_BODY_MAX_BYTES)
        throw new Error("Transformed image exceeds the size limit.");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * How long an eligible edge-cache entry may live (issue #405). Object keys are
 * immutable UUID paths, so bytes cannot go stale under a key; the bound exists
 * only so an entry for a deleted object ages out of the datacenter instead of
 * lingering indefinitely behind an authorization that will never pass again.
 */
const MEDIA_CACHE_TTL_SECONDS = 6 * 60 * 60;

/** A synthetic path prefix that can never collide with a real media object key. */
const MEDIA_CACHE_PATH_PREFIX = "/__media-edge-cache/";

/**
 * Profile originals (`.orig`) are owner-only source material with little
 * repeat-view value; they stay out of the cache. Link-card images are
 * purgeable by moderation and authorize with a constant, so a cached copy
 * would outlive the purge; they always read R2, where the purge has already
 * deleted the object. Everything else the resolver serves — post images,
 * profile displays, game-cover images, plus derived variants — lives under
 * immutable UUID keys.
 */
function cacheEligible(key: string): boolean {
  return !key.includes(".orig") && !key.startsWith("link-cards/");
}

/**
 * The canonical cache key (issue #405): a synthetic GET under the deployment's
 * own origin, built from the object key alone. Cookies, session headers, query
 * strings and viewer identity cannot vary it, because none of them participate
 * in its construction; two authorized viewers in the same datacenter therefore
 * share one entry, while the per-request Postgres-backed authorizations remain the only
 * admission decision.
 */
function cacheRequestFor(key: string, request: Request): Request {
  const url = new URL(`${MEDIA_CACHE_PATH_PREFIX}${encodeURIComponent(key)}`, request.url);
  return new Request(url.href, { method: "GET" });
}

/** The browser-facing response is private regardless of what the cache holds. */
function deliveredResponse(
  body: ReadableStream<Uint8Array> | null,
  contentType: string,
  size: number,
  contentRange?: string,
): Response {
  return new Response(body, {
    status: contentRange ? 206 : 200,
    headers: {
      ...(isAudioType(contentType) && { "accept-ranges": "bytes" }),
      ...(contentRange && { "content-range": contentRange }),
      "content-type": contentType,
      "content-length": String(size),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-disposition": "inline",
    },
  });
}

/** Reuse per isolate. Private delivery always inherits the base's current visibility. */
export function createWorkerMediaResolver(deps: MediaDependencies) {
  let generating = false;
  async function objectFor(key: string): Promise<R2ObjectBody | null> {
    const variant = parseMediaVariantKey(key);
    if (!variant) return deps.bucket.get(key);
    const existing = await deps.bucket.get(key);
    if (existing) return existing;
    const base = await deps.bucket.get(variant.baseKey);
    if (!base) return null;
    // Keep animations intact and avoid sending oversized or unexpected objects
    // to the image decoder. Upload validation owns the accepted raster formats.
    const contentType = base.httpMetadata?.contentType;
    if (
      !contentType ||
      !isAllowedImageType(contentType) ||
      contentType === "image/gif" ||
      base.size > LARGE_BODY_MAX_BYTES ||
      generating
    )
      return base;

    generating = true;
    let source: ReadableStream<Uint8Array> | undefined;
    let output: ReadableStream<Uint8Array> | undefined;
    try {
      source = base.body.pipeThrough(
        new TransformStream<unknown, Uint8Array>({
          transform(chunk, controller) {
            if (!(chunk instanceof Uint8Array)) throw new Error("Invalid image stream chunk.");
            controller.enqueue(chunk);
          },
        }),
      );
      const transformed = await deps.images
        .input(source)
        .transform({ width: variant.width, fit: "scale-down" })
        .output({ format: "image/webp", quality: 80, anim: false });
      if (transformed.contentType() !== "image/webp") {
        output = transformed.image();
        throw new Error("Unexpected transformed image type.");
      }
      output = transformed.response().body ?? undefined;
      if (!output) throw new Error("Missing transformed image body.");
      // R2 needs a known upload length. Bound the output and allow only one
      // generation per isolate; concurrent misses can safely serve the original.
      // Inventory reconciliation catches a late write after source deletion.
      await deps.bucket.put(key, await imageBytes(output), {
        httpMetadata: { contentType: "image/webp" },
      });
      return (await deps.bucket.get(key)) ?? deps.bucket.get(variant.baseKey);
    } catch {
      // Provider errors can contain private object details. Report only the event;
      // the original is fetched again because Images may have consumed its body.
      try {
        deps.observe({ event: "image_transform_failed" });
      } catch {
        /* Logging must not prevent the original-image fallback. */
      }
      return deps.bucket.get(variant.baseKey);
    } finally {
      generating = false;
      if (source && !source.locked) await source.cancel().catch(() => {});
      if (!base.body.locked) await base.body.cancel().catch(() => {});
      if (output && !output.locked) await output.cancel().catch(() => {});
    }
  }

  return async (
    key: string,
    viewerId: string | null,
    request: Request,
    waitUntil?: WaitUntil,
  ): Promise<Response | null> => {
    if (!isSafeObjectKey(key)) return null;
    const variant = parseMediaVariantKey(key);
    // Structural key validation accepts variant suffixes; only the shared width
    // allowlist may grant transformation work or retrieval of a derived object.
    if (/\.w\d+\.webp$/.test(key) && !variant) return null;
    const baseKey = variant?.baseKey ?? key;
    // Authorization runs before any cache consultation (issue #405): the edge
    // cache can never answer on behalf of the database, only after it.
    if (!(await deps.authorize(baseKey, viewerId))) return null;

    // Safari plays and seeks a voice note only through byte ranges. Parts are
    // read straight from R2 and never cached. Nothing here sends a validator,
    // so an `If-Range` cannot match and gets the whole file.
    const rangeHeader =
      request.method === "GET" && !request.headers.has("if-range")
        ? request.headers.get("range")
        : null;
    if (rangeHeader) {
      const stored = await deps.bucket.head(key);
      const contentType = stored?.httpMetadata?.contentType;
      if (stored && isAudioType(contentType)) {
        const range = parseRange(rangeHeader, stored.size);
        // As below, both answers check again: visibility may have changed during the reads.
        if (range === "unsatisfiable") {
          if (!(await deps.authorize(baseKey, viewerId))) return null;
          const headers = { "content-range": `bytes */${stored.size}` };
          return new Response(null, { status: 416, headers });
        }
        if (range) {
          const part = await deps.bucket.get(key, { range });
          if (part && (await deps.authorize(baseKey, viewerId))) {
            const last = range.offset + range.length - 1;
            const contentRange = `bytes ${range.offset}-${last}/${stored.size}`;
            return deliveredResponse(part.body, contentType, range.length, contentRange);
          }
          await part?.body.cancel().catch(() => {});
          return null;
        }
      }
    }

    const cacheable = cacheEligible(key);
    const cacheRequest = cacheable ? cacheRequestFor(key, request) : undefined;
    if (cacheRequest) {
      let cached: Response | undefined;
      let cacheAvailable = true;
      try {
        cached = await caches.default.match(cacheRequest);
      } catch {
        // Behind Cloudflare Access or on a runtime without the Cache API the
        // resolver must keep serving from R2 exactly as before. An unavailable
        // cache is not a miss, so nothing is recorded for it.
        cacheAvailable = false;
      }
      if (cached?.body) {
        const contentType = cached.headers.get("content-type") ?? "";
        const length = Number(cached.headers.get("content-length"));
        // A block, ban, replacement or deletion during cache lookup must take
        // effect before cached bytes are delivered — the same second
        // authorization the R2 path applies after its I/O.
        if (isDeliverableContentType(contentType) && Number.isSafeInteger(length) && length >= 0) {
          if (!(await deps.authorize(baseKey, viewerId))) {
            await cached.body.cancel().catch(() => {});
            return null;
          }
          try {
            deps.observe({ event: "media_cache_hit" });
          } catch {
            /* Telemetry must not gate delivery. */
          }
          return deliveredResponse(
            request.method === "HEAD" ? null : cached.body,
            contentType,
            length,
          );
        }
        await cached.body.cancel().catch(() => {});
      } else if (cacheAvailable) {
        // `match` answers undefined for an ordinary miss (or an entry with no body).
        try {
          deps.observe({ event: "media_cache_miss" });
        } catch {
          /* Telemetry must not gate delivery. */
        }
      }
    }

    const object = await objectFor(key);
    if (!object) return null;
    let delivered = false;
    try {
      const contentType = object.httpMetadata?.contentType;
      if (!contentType || !isDeliverableContentType(contentType)) return null;
      // A block, ban, replacement or deletion during R2/Images I/O must take
      // effect before we issue the response, including already-cached variants.
      if (!(await deps.authorize(baseKey, viewerId))) return null;
      const head = request.method === "HEAD";
      // A full-size original standing in for a thumbnail that could not be made
      // yet must not be cached as that thumbnail. A GIF is always its own.
      const cacheAs = object.key === key || contentType === "image/gif" ? cacheRequest : undefined;
      // The browser gets one branch of the body and the edge cache the other,
      // so population never delays or duplicates the R2 read. Ineligible keys
      // and HEAD requests skip the split and stream the object directly.
      const [outbound, stored] = head
        ? [null, null]
        : cacheAs
          ? object.body.tee()
          : [object.body, null];
      const response = deliveredResponse(outbound, contentType, object.size);
      delivered = !head;
      if (cacheAs && stored) {
        // The stored copy is not the browser-facing response: it must carry a
        // cacheable policy or the Cache API refuses to keep it, while every
        // response this resolver returns to a viewer stays private.
        const population = caches.default
          .put(
            cacheAs,
            new Response(stored, {
              headers: {
                "content-type": contentType,
                "content-length": String(object.size),
                "cache-control": `public, max-age=${MEDIA_CACHE_TTL_SECONDS}`,
              },
            }),
          )
          .catch(() => {
            try {
              deps.observe({ event: "media_cache_population_failed" });
            } catch {
              /* Telemetry must not gate delivery. */
            }
          });
        if (waitUntil) waitUntil(population);
        else await population;
      }
      return response;
    } finally {
      if (!delivered) await object.body.cancel().catch(() => {});
    }
  };
}
