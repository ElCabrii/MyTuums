import { api } from "./testing/api.js";
import { jsonRequest, restRequest } from "./testing/rest.js";
import { closeDb, db } from "./testing/runtime.js";
/**
 * Integration pins for link preview cards (issue #260).
 *
 * The headline risk is SSRF: a signed-in author's text must never be able to
 * make the server dial a private address. The private-range pins below run
 * against a REAL local HTTP server and the REAL production transport — a
 * loopback listener that would answer if anything reached it — so they prove
 * the refusal, not a mock of it. The behavioural pins (fetch once per window,
 * the stored lead image, negative caching) use a fake transport for the same
 * reason the post-attachment suite uses a fake bucket: the boundary under test
 * is the procedure and the row, not somebody else's web server.
 */
import { createServer, type Server } from "node:http";
import { eq } from "drizzle-orm";

import { linkCard, mediaIntent } from "@my-tuums/db/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Context } from "./context.js";
import { createRateLimiter } from "./testing/rate-limiter.js";
import { LINK_CARD_REFRESH_MS, LINK_CARD_RETRY_MS } from "./constants.js";
import { resolveLinkCard, type LinkCardView } from "./link-card.js";
import { cleanupMediaIntents } from "./media-intents.js";
import { purgeLinkCard } from "./moderation.js";
import { RATE_LIMITS } from "./rate-limit.js";
import { createLinkFetchTransport } from "./link-card-node.js";
import { LinkServiceUnavailableError, type LinkFetchTransport } from "./link-card-http.js";
import {
  contextFor,
  createTestUser,
  freshSessionFor,
  setUserRole,
  testStorage,
  testStorageObjects,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** A genuine 2x2 PNG — the stored lead image validates real container bytes. */
const PNG_BYTES = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

const OG_PAGE = `
  <html><head>
    <meta property="og:site_name" content="Example Weekly">
    <meta property="og:title" content="A very good article">
    <meta property="og:description" content="What it is about">
    <meta property="og:image" content="/cover.png">
  </head></html>`;

/**
 * A transport that answers the two requests a happy-path card makes from
 * memory, counting both. Lookups resolve globally so the address guard runs
 * and passes for real.
 */
function scriptedTransport(options: {
  html?: () => string;
  image?: () => Uint8Array;
}): LinkFetchTransport & { htmlRequests: number; imageRequests: number } {
  const transport: LinkFetchTransport & { htmlRequests: number; imageRequests: number } = {
    htmlRequests: 0,
    imageRequests: 0,
    lookup: () => Promise.resolve(["93.184.216.34"]),
    fetch: (target) => {
      if (target.pathname === "/cover.png") {
        transport.imageRequests += 1;
        const image = options.image?.();
        if (image === undefined) return Promise.reject(new Error("connection reset"));
        return Promise.resolve(new Response(image, { headers: { "content-type": "image/png" } }));
      }
      transport.htmlRequests += 1;
      const html = options.html?.();
      if (html === undefined) return Promise.reject(new Error("connection reset"));
      return Promise.resolve(
        new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
      );
    },
  };
  return transport;
}

/** A context whose link traffic goes to `transport`. */
function contextWithTransport(user: TestUser, transport: LinkFetchTransport): Context {
  return { ...contextFor(user), linkTransport: transport };
}

/** Every test fetches a URL of its own — `link_card` rows survive across tests in this file.
 */
const url = (path: string) => `https://example.com${path}`;

/** What a card shows: a refresh that keeps it moves only the date of its last fetch. */
const shown = (card: LinkCardView | null) => ({ ...card, fetchedAt: null });

describe("post.linkCard", () => {
  it("refuses to fetch a loopback target — a real local server that never hears a request", async () => {
    const user = await createTestUser();
    let requests = 0;
    const server: Server = await new Promise((resolve) => {
      const listener = createServer((req, res) => {
        requests += 1;
        res.writeHead(200, { "content-type": "text/html" });
        res.end(OG_PAGE);
      });
      listener.listen(0, "127.0.0.1", () => resolve(listener));
    });
    // SAFETY: the listener is bound and listening by the time the listen
    // callback runs, so `address()` is the non-null AddressInfo form.
    const port = (server.address() as { port: number }).port;

    try {
      // A literal loopback IP (dotted and bracketed IPv6), and the
      // `localhost` name that resolves to it — all must be refused before any
      // connection is attempted.
      for (const target of [
        `http://127.0.0.1:${port}/page`,
        `http://localhost:${port}/page`,
        `http://[::1]:${port}/page`,
      ]) {
        const result = await api.post.linkCard(contextFor(user), { url: target });
        expect(result.card).toBeNull();
      }
      expect(requests).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses a private-range target by literal address", async () => {
    const user = await createTestUser();
    const result = await api.post.linkCard(contextFor(user), { url: "http://192.168.1.10/admin" });
    expect(result.card).toBeNull();

    // And the refusal is cached: no row, or a negative one — never a card.
    const [row] = await db
      .select()
      .from(linkCard)
      .where(eq(linkCard.url, "http://192.168.1.10/admin"));
    expect(row?.title ?? null).toBeNull();
  });

  it("the transport's own fetch refuses a loopback connect — the rebinding backstop holds without the pre-flight", async () => {
    // The pins above prove `guardedLinkFetch` refuses before fetching; this
    // one proves the SECOND layer: the default transport's fetch rides a
    // dispatcher whose connect-time lookup re-applies the range table, so
    // even a resolver answer the pre-flight never saw cannot open a socket
    // to loopback. A rebinding DNS server exploits exactly that gap — a
    // public answer for the check, a private one for the connect — and this
    // is the closest a test without a hostile resolver can get to it: call
    // fetch directly, with no pre-flight, against a name that re-resolves
    // to 127.0.0.1.
    let requests = 0;
    const server: Server = await new Promise((resolve) => {
      const listener = createServer((req, res) => {
        requests += 1;
        res.writeHead(200, { "content-type": "text/html" });
        res.end(OG_PAGE);
      });
      listener.listen(0, "127.0.0.1", () => resolve(listener));
    });
    // SAFETY: the listener is bound and listening by the time the listen
    // callback runs, so `address()` is the non-null AddressInfo form.
    const port = (server.address() as { port: number }).port;

    try {
      const transport = createLinkFetchTransport();
      const settled = await transport
        .fetch(new URL(`http://localhost:${port}/page`), {
          signal: new AbortController().signal,
        })
        .then(
          () => undefined,
          (error: Error) => error,
        );
      expect(settled).toBeInstanceOf(Error);
      const cause = settled instanceof Error ? settled.cause : undefined;
      expect(cause).toBeInstanceOf(Error);
      expect(cause instanceof Error ? cause.message : "").toContain("connect-time");
      expect(requests).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rejects a non-http(s) URL at the input schema", async () => {
    const user = await createTestUser();
    const response = await restRequest(
      "/api/v1/link-cards",
      jsonRequest("POST", { url: "javascript:alert(1)" }),
      user,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
  });

  /** What a signed-out reader gets: the REST GET, which only ever reads the cache. */
  async function anonymousCard(target: string, linkTransport: LinkFetchTransport) {
    const response = await restRequest(
      `/api/v1/link-cards?url=${encodeURIComponent(target)}`,
      {},
      undefined,
      { linkTransport },
    );
    expect(response.status).toBe(200);
    return response.json();
  }

  it("an anonymous caller never fetches or stores a card for an uncached URL", async () => {
    const transport = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
    const target = url("/anon-miss");
    const objectsBefore = testStorageObjects.size;

    const result = await anonymousCard(target, transport);

    expect(result).toEqual({ card: null });
    expect(transport.htmlRequests).toBe(0);
    expect(transport.imageRequests).toBe(0);
    expect(await db.select().from(linkCard).where(eq(linkCard.url, target))).toEqual([]);
    expect(testStorageObjects.size).toBe(objectsBefore);
  });

  it("an anonymous caller is served the card a member already unfurled", async () => {
    const user = await createTestUser();
    const transport = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
    const target = url("/anon-hit");
    const member = await api.post.linkCard(
      { ...contextFor(user), linkTransport: transport },
      { url: target },
    );
    expect(member.card).not.toBeNull();

    const anonymous = await anonymousCard(target, transport);

    expect(anonymous).toEqual({
      card: { ...member.card, fetchedAt: member.card?.fetchedAt.toISOString() },
    });
    expect(transport.htmlRequests).toBe(1);
  });

  it("an anonymous caller is served a stale card, its age included, without revalidating it", async () => {
    const user = await createTestUser();
    const transport = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
    const target = url("/anon-stale");
    const member = await api.post.linkCard(
      { ...contextFor(user), linkTransport: transport },
      { url: target },
    );
    expect(member.card).not.toBeNull();
    await db
      .update(linkCard)
      .set({ fetchedAt: new Date(0) })
      .where(eq(linkCard.url, target));

    const anonymous = await anonymousCard(target, transport);

    // The web app reads that age to have the card fetched again for a signed-in viewer.
    expect(anonymous).toEqual({
      card: { ...member.card, fetchedAt: new Date(0).toISOString() },
    });
    expect(transport.htmlRequests).toBe(1);
  });

  it("returns the card, stores the lead image under /media/, and fetches the URL only once per window", async () => {
    const user = await createTestUser();
    const transport = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });

    const pageUrl = url("/once");
    const first = await api.post.linkCard(contextWithTransport(user, transport), { url: pageUrl });
    expect(first.card).toEqual({
      url: pageUrl,
      domain: "Example Weekly",
      title: "A very good article",
      description: "What it is about",
      imageUrl: first.card?.imageUrl ?? null,
      fetchedAt: first.card?.fetchedAt,
    });

    // The image is stored under our own prefix and served from /media/, never
    // hot-linked from the target.
    expect(first.card?.imageUrl).toMatch(/^\/media\/link-cards\/[a-f0-9-]+\.png$/);
    // One object stored, and the upload intent was consumed by the card row.
    expect([...testStorageObjects.keys()]).toEqual([first.card?.imageUrl?.slice("/media/".length)]);
    expect(
      await db
        .select()
        .from(mediaIntent)
        .where(eq(mediaIntent.scope, `link:${pageUrl}`)),
    ).toEqual([]);

    const second = await api.post.linkCard(contextWithTransport(user, transport), { url: pageUrl });
    expect(second.card).toEqual(first.card);
    expect(transport.htmlRequests).toBe(1);
    expect(transport.imageRequests).toBe(1);
  });

  it("refetches once the revalidation window has expired, replacing the stored image", async () => {
    const user = await createTestUser();
    const transport = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });

    const pageUrl = url("/revalidate");
    const first = await api.post.linkCard(contextWithTransport(user, transport), { url: pageUrl });
    const firstImage = first.card?.imageUrl;

    // Age the row past the window, then ask again: one more fetch pair, a new
    // image object, and the previous object removed.
    await db
      .update(linkCard)
      .set({ fetchedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) })
      .where(eq(linkCard.url, pageUrl));

    const second = await api.post.linkCard(contextWithTransport(user, transport), { url: pageUrl });
    expect(transport.htmlRequests).toBe(2);
    expect(second.card?.imageUrl).toMatch(/^\/media\/link-cards\//);
    expect(second.card?.imageUrl).not.toBe(firstImage);
    const [row] = await db.select().from(linkCard).where(eq(linkCard.url, pageUrl));
    expect(row?.imageMediaPath).toBe(second.card?.imageUrl);
  });

  it("caches a URL with no Open Graph payload as a negative entry — once per window, not per view", async () => {
    const user = await createTestUser();
    const transport = scriptedTransport({
      html: () => "<html><head><title>not open graph</title></head></html>",
    });

    const pageUrl = url("/no-payload");
    const first = await api.post.linkCard(contextWithTransport(user, transport), { url: pageUrl });
    expect(first.card).toBeNull();

    const second = await api.post.linkCard(contextWithTransport(user, transport), { url: pageUrl });
    expect(second.card).toBeNull();
    expect(transport.htmlRequests).toBe(1);

    const [row] = await db.select().from(linkCard).where(eq(linkCard.url, pageUrl));
    expect(row?.title).toBeNull();
    expect(row?.domain).toBeNull();
  });

  it("keeps serving the stale card when a revalidation fetch fails — the row keeps its card too", async () => {
    const user = await createTestUser();
    const pageUrl = url("/stale-grace");
    const seeded = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
    const first = await api.post.linkCard(contextWithTransport(user, seeded), { url: pageUrl });
    expect(first.card).not.toBeNull();

    await db
      .update(linkCard)
      .set({ fetchedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) })
      .where(eq(linkCard.url, pageUrl));

    const dead = scriptedTransport({ html: undefined });
    const second = await api.post.linkCard(contextWithTransport(user, dead), { url: pageUrl });
    expect(shown(second.card)).toEqual(shown(first.card));

    // The failed revalidation must not blank the row: a negative overwrite
    // here would make the very next request (fresh row) drop every post
    // carrying the URL back to a plain link because one window caught the
    // target down.
    const [row] = await db.select().from(linkCard).where(eq(linkCard.url, pageUrl));
    expect(row?.title).toBe(first.card?.title);
    expect(row?.imageMediaPath).toBe(first.card?.imageUrl);

    // And the next caller is served from that preserved row without another
    // doomed outbound attempt.
    const third = await api.post.linkCard(contextWithTransport(user, dead), { url: pageUrl });
    expect(third.card).toEqual(second.card);
    expect(dead.htmlRequests).toBe(1);
  });

  describe("when our own link service is busy or down (plan 007)", () => {
    const down: LinkFetchTransport = {
      lookup: () => Promise.reject(new LinkServiceUnavailableError()),
      fetch: () => Promise.reject(new LinkServiceUnavailableError()),
    };
    const hour = 60 * 60 * 1000;
    const rowFor = async (target: string) => {
      const [row] = await db.select().from(linkCard).where(eq(linkCard.url, target));
      return row;
    };
    /** How long until the row is stale again. */
    const staleIn = (row: { fetchedAt: Date }) =>
      row.fetchedAt.getTime() + LINK_CARD_REFRESH_MS - Date.now();

    it("retries after about a minute instead of saving no preview for a week", async () => {
      const user = await createTestUser();
      const target = url("/service-down");
      expect(await resolveLinkCard(contextWithTransport(user, down), target)).toBeNull();

      const row = await rowFor(target);
      expect(row?.title).toBeNull();
      expect(staleIn(row)).toBeGreaterThan(LINK_CARD_RETRY_MS - 10_000);
      expect(staleIn(row)).toBeLessThanOrEqual(LINK_CARD_RETRY_MS);

      // Inside the minute nothing dials out; a minute later the card appears.
      const healthy = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
      expect(await resolveLinkCard(contextWithTransport(user, healthy), target)).toBeNull();
      expect(healthy.htmlRequests).toBe(0);
      await db
        .update(linkCard)
        .set({ fetchedAt: new Date(row.fetchedAt.getTime() - 2 * 60_000) })
        .where(eq(linkCard.url, target));
      const card = await resolveLinkCard(contextWithTransport(user, healthy), target);
      expect(card?.title).toBe("A very good article");
    });

    it("keeps a saved good card untouched and retries in a minute", async () => {
      const user = await createTestUser();
      const target = url("/saved-then-down");
      const seeded = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
      const first = await resolveLinkCard(contextWithTransport(user, seeded), target);
      expect(first).not.toBeNull();
      const saved = await rowFor(target);
      await db
        .update(linkCard)
        .set({ fetchedAt: new Date(Date.now() - 8 * 24 * hour) })
        .where(eq(linkCard.url, target));

      const kept = await resolveLinkCard(contextWithTransport(user, down), target);
      expect(shown(kept)).toEqual(shown(first));

      const row = await rowFor(target);
      expect({ ...row, fetchedAt: null }).toEqual({ ...saved, fetchedAt: null });
      expect(staleIn(row)).toBeLessThanOrEqual(LINK_CARD_RETRY_MS);
    });

    it("does not swap a saved card with an image for one without when only the image fetch fails", async () => {
      const user = await createTestUser();
      const target = url("/image-service-down");
      const seeded = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
      const first = await resolveLinkCard(contextWithTransport(user, seeded), target);
      expect(first?.imageUrl).toMatch(/^\/media\/link-cards\//);
      const saved = await rowFor(target);
      await db
        .update(linkCard)
        .set({ fetchedAt: new Date(Date.now() - 8 * 24 * hour) })
        .where(eq(linkCard.url, target));

      // The page loads (with a new title), then the service fails on the image.
      const imageDown: LinkFetchTransport = {
        lookup: () => Promise.resolve(["93.184.216.34"]),
        fetch: (page) =>
          page.pathname === "/cover.png"
            ? Promise.reject(new LinkServiceUnavailableError())
            : Promise.resolve(
                new Response(OG_PAGE.replace("A very good article", "A new title"), {
                  headers: { "content-type": "text/html" },
                }),
              ),
      };
      const kept = await resolveLinkCard(contextWithTransport(user, imageDown), target);
      expect(shown(kept)).toEqual(shown(first));

      const row = await rowFor(target);
      expect({ ...row, fetchedAt: null }).toEqual({ ...saved, fetchedAt: null });
      expect(staleIn(row)).toBeLessThanOrEqual(LINK_CARD_RETRY_MS);
    });

    it("keeps a saved card and its image when storing the refreshed image fails", async () => {
      const user = await createTestUser();
      const target = url("/image-store-down");
      const transport = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
      const first = await resolveLinkCard(contextWithTransport(user, transport), target);
      expect(first?.imageUrl).toMatch(/^\/media\/link-cards\//);
      const saved = await rowFor(target);
      await db
        .update(linkCard)
        .set({ fetchedAt: new Date(Date.now() - 8 * 24 * hour) })
        .where(eq(linkCard.url, target));

      const bucketDown = {
        ...contextWithTransport(user, transport),
        storage: { ...testStorage, put: () => Promise.reject(new Error("bucket down")) },
      };
      const kept = await resolveLinkCard(bucketDown, target);
      expect(shown(kept)).toEqual(shown(first));

      const row = await rowFor(target);
      expect({ ...row, fetchedAt: null }).toEqual({ ...saved, fetchedAt: null });
      expect(staleIn(row)).toBeLessThanOrEqual(LINK_CARD_RETRY_MS);
      // The write may have landed before its error: the intent stays for cleanup.
      const intents = await db.select().from(mediaIntent);
      expect(intents.filter(({ scope }) => scope === `link:${target}`)).toHaveLength(1);
    });

    it("still caches a refused address and a dead target for the whole window", async () => {
      const user = await createTestUser();
      let refusedFetches = 0;
      const refused: LinkFetchTransport = {
        lookup: () => Promise.resolve(["10.0.0.8"]),
        fetch: () => {
          refusedFetches += 1;
          return Promise.reject(new Error("must not be reached"));
        },
      };
      const dead = scriptedTransport({ html: undefined });
      for (const [path, transport] of [
        ["/refused-address", refused],
        ["/dead-target", dead],
      ] as const) {
        const target = url(path);
        expect(await resolveLinkCard(contextWithTransport(user, transport), target)).toBeNull();
        expect(staleIn(await rowFor(target))).toBeGreaterThan(LINK_CARD_REFRESH_MS - 10_000);
      }
      // The address guard refused it: nothing was ever dialled, which a network
      // failure would not show.
      expect(refusedFetches).toBe(0);
    });

    it("leaves a card purged while the service was down purged", async () => {
      const user = await createTestUser();
      const target = url("/purged-while-down");
      const seeded = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
      await resolveLinkCard(contextWithTransport(user, seeded), target);
      const aged = new Date(Date.now() - 8 * 24 * hour);
      await db.update(linkCard).set({ fetchedAt: aged }).where(eq(linkCard.url, target));

      const purgingThenDown: LinkFetchTransport = {
        lookup: () => Promise.resolve(["93.184.216.34"]),
        fetch: async () => {
          await db
            .update(linkCard)
            .set({
              domain: null,
              title: null,
              description: null,
              imageMediaPath: null,
              purgedAt: new Date(),
              purgedBy: user.id,
              purgedReason: "hostile",
            })
            .where(eq(linkCard.url, target));
          throw new LinkServiceUnavailableError();
        },
      };
      expect(await resolveLinkCard(contextWithTransport(user, purgingThenDown), target)).toBeNull();

      const row = await rowFor(target);
      expect(row.purgedAt).not.toBeNull();
      expect(row.title).toBeNull();
      expect(row.fetchedAt).toEqual(aged);
    });
  });

  it("refuses an oversized target and a slow one, and the post still gets no card", async () => {
    const user = await createTestUser();
    const oversized: LinkFetchTransport = {
      lookup: () => Promise.resolve(["93.184.216.34"]),
      fetch: () =>
        Promise.resolve(
          new Response("x".repeat(1024 * 1024), { headers: { "content-type": "text/html" } }),
        ),
    };
    expect(
      await resolveLinkCard(contextWithTransport(user, oversized), url("/oversized"), {
        timeoutMs: 1000,
      }),
    ).toBeNull();

    const slow: LinkFetchTransport = {
      lookup: () => Promise.resolve(["93.184.216.34"]),
      fetch: () => new Promise<Response>(() => {}),
    };
    expect(
      await resolveLinkCard(contextWithTransport(user, slow), url("/slow"), { timeoutMs: 50 }),
    ).toBeNull();
  });

  it("a refresh whose new snapshot has no image removes the previous object too", async () => {
    const user = await createTestUser();
    const pageUrl = url("/image-dropped");
    // First fetch: a card with a lead image.
    const withImage = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
    const first = await api.post.linkCard(contextWithTransport(user, withImage), { url: pageUrl });
    expect(first.card?.imageUrl).toMatch(/^\/media\/link-cards\//);
    const firstKey = first.card?.imageUrl?.replace("/media/", "");
    expect(firstKey && testStorageObjects.has(firstKey)).toBe(true);

    // Age the row, then refetch a page that no longer offers an image: the
    // old object must not linger in the bucket until reconcile-media runs.
    await db
      .update(linkCard)
      .set({ fetchedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) })
      .where(eq(linkCard.url, pageUrl));

    const bare = `<html><head>
        <meta property="og:site_name" content="Example Weekly">
        <meta property="og:title" content="A very good article">
      </head></html>`;
    const withoutImage = scriptedTransport({ html: () => bare });
    const second = await api.post.linkCard(contextWithTransport(user, withoutImage), {
      url: pageUrl,
    });
    expect(second.card?.imageUrl).toBeNull();
    expect(firstKey && testStorageObjects.has(firstKey)).toBe(false);
  });

  it("the linkCard tier gates the procedure — a 301st unfurl in a minute trips TOO_MANY_REQUESTS", async () => {
    const user = await createTestUser();
    const transport = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
    const isolated = createRateLimiter();
    const services = { rateLimiter: isolated, linkTransport: transport };

    const pageUrl = url("/budget");
    const unfurl = () =>
      restRequest("/api/v1/link-cards", jsonRequest("POST", { url: pageUrl }), user, services);
    for (let i = 0; i < 300; i += 1) {
      expect((await unfurl()).status).toBe(200);
    }

    const refused = await unfurl();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { code: "TOO_MANY_REQUESTS" } });
  });

  it("charges the fetch budget only for a page it fetches, and fetches nothing past it", async () => {
    const user = await createTestUser();
    const transport = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
    const services = { rateLimiter: createRateLimiter(), linkTransport: transport };
    const unfurl = async (path: string, viewer = user) => {
      const body = jsonRequest("POST", { url: url(path) });
      const response = await restRequest("/api/v1/link-cards", body, viewer, services);
      expect(response.status).toBe(200);
      return response.json();
    };
    const { limit } = RATE_LIMITS.linkCardFetch;

    // One fetch, then more views of the stored card than the whole budget holds.
    const stored = await unfurl("/fetch-budget/0");
    expect(stored).toMatchObject({ card: { title: "A very good article" } });
    for (let view = 0; view < limit; view += 1) {
      expect(await unfurl("/fetch-budget/0")).toEqual(stored);
    }
    // Those views were free: every other fetch of the budget is still there.
    for (let page = 1; page < limit; page += 1) {
      expect(await unfurl(`/fetch-budget/${page}`)).toMatchObject({
        card: { title: "A very good article" },
      });
    }
    expect(transport.htmlRequests).toBe(limit);

    // Past it, a new link has no card and leaves no row, so the next viewer can still fetch it.
    expect(await unfurl("/fetch-budget/over")).toEqual({ card: null });
    const over = eq(linkCard.url, url("/fetch-budget/over"));
    expect(await db.select().from(linkCard).where(over)).toEqual([]);
    // A stored card keeps being served, even one that is due for a refresh.
    await db
      .update(linkCard)
      .set({ fetchedAt: new Date(0) })
      .where(eq(linkCard.url, url("/fetch-budget/0")));
    expect(await unfurl("/fetch-budget/0")).toMatchObject({
      card: { title: "A very good article", fetchedAt: new Date(0).toISOString() },
    });
    expect(transport.htmlRequests).toBe(limit);

    // The budget is each account's own.
    const other = await createTestUser();
    expect(await unfurl("/fetch-budget/over", other)).toMatchObject({
      card: { title: "A very good article" },
    });
  });
});

describe("moderation.purgeLinkCard", () => {
  /** A user promoted to moderator through the row, re-fetched so the session carries the role. */
  async function moderatorUser(): Promise<TestUser> {
    const user = await createTestUser();
    await setUserRole(user.id, "moderator");
    return freshSessionFor(user);
  }

  it("purges the card for every post carrying the URL — permanently, and removes the stored image", async () => {
    const viewer = await createTestUser();
    const moderator = await moderatorUser();
    const transport = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });

    const pageUrl = url("/purge");
    const seeded = await api.post.linkCard(contextWithTransport(viewer, transport), {
      url: pageUrl,
    });
    expect(seeded.card).not.toBeNull();
    const imageKey = seeded.card?.imageUrl?.replace("/media/", "");
    expect(imageKey && testStorageObjects.has(imageKey)).toBe(true);

    const purged = await api.moderation.purgeLinkCard(contextWithTransport(moderator, transport), {
      url: pageUrl,
      reason: "phishing preview",
    });
    expect(purged).toEqual({ url: pageUrl, purged: true });

    // Every post sharing the URL loses the preview…
    const after = await api.post.linkCard(contextWithTransport(viewer, transport), {
      url: pageUrl,
    });
    expect(after.card).toBeNull();

    // …the stored image object is gone…
    expect(imageKey && testStorageObjects.has(imageKey)).toBe(false);

    // …the row records the purge rather than deleting it (a deletion would be
    // refetched and the card would return)…
    const [row] = await db.select().from(linkCard).where(eq(linkCard.url, pageUrl));
    expect(row?.title).toBeNull();
    expect(row?.imageMediaPath).toBeNull();
    expect(row?.purgedAt).not.toBeNull();
    expect(row?.purgedBy).toBe(moderator.id);
    expect(row?.purgedReason).toBe("phishing preview");

    // …and no revalidation window re-opens it: aging the row past the window
    // still serves no card and refetches nothing.
    await db
      .update(linkCard)
      .set({ fetchedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) })
      .where(eq(linkCard.url, pageUrl));
    const refetchAttempt = await api.post.linkCard(contextWithTransport(viewer, transport), {
      url: pageUrl,
    });
    expect(refetchAttempt.card).toBeNull();
    expect(transport.htmlRequests).toBe(1);
  });

  it("purges the card during a fetch and the purge wins", async () => {
    const user = await createTestUser();
    const moderator = await moderatorUser();
    const target = url("/purge-during-fetch");
    await db.insert(linkCard).values({
      id: crypto.randomUUID(),
      url: target,
      domain: "example.com",
      title: "Old title",
      fetchedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
    });
    const transport = scriptedTransport({ html: () => OG_PAGE, image: () => PNG_BYTES });
    const purging: LinkFetchTransport = {
      ...transport,
      fetch: async (page, init) => {
        if (page.pathname !== "/cover.png") {
          await purgeLinkCard(db, testStorage, {
            url: target,
            actorId: moderator.id,
            reason: "Removed",
          });
        }
        return transport.fetch(page, init);
      },
    };

    expect(await resolveLinkCard(contextWithTransport(user, purging), target)).toBeNull();
    const [row] = await db.select().from(linkCard).where(eq(linkCard.url, target));
    expect(row).toMatchObject({ title: null, imageMediaPath: null, purgedBy: moderator.id });

    await db
      .update(mediaIntent)
      .set({ readyAt: new Date(0) })
      .where(eq(mediaIntent.scope, `link:${target}`));
    await cleanupMediaIntents(db, testStorage, `link:${target}`);
    expect(testStorageObjects.size).toBe(0);
  });

  it("refuses a caller below the moderation hierarchy, and a URL with no card", async () => {
    const user = await createTestUser();
    const moderator = await moderatorUser();

    await expect(
      api.moderation.purgeLinkCard(contextFor(user), {
        url: url("/unpurged"),
        reason: "no card to purge",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      api.moderation.purgeLinkCard(contextFor(moderator), {
        url: url("/unpurged"),
        reason: "no card to purge",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
