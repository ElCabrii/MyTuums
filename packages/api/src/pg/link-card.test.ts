import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { LINK_CARD_REFRESH_MS, LINK_CARD_RETRY_MS } from "../constants.js";
import type { LinkFetchTransport } from "../link-card-http.js";
import { LinkServiceUnavailableError } from "../link-card-http.js";
import { cleanupMediaIntents } from "./media-intents.js";
import { purgeLinkCard } from "./moderation.js";
import { resolveLinkCard } from "./link-card.js";

/**
 * The link-card cache on Postgres: one stored card per URL, one lead image,
 * the revalidation windows, and the moderation purge that always wins. The
 * outbound SSRF rules are shared code and only exercised here through the
 * same transport the Worker uses.
 */

let pg: PgTestDatabase;
let db: PgDatabase;

const url = "https://example.com/article";
const html =
  '<meta property="og:title" content="A title"><meta property="og:image" content="/cover.png">';
const png = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function storage() {
  const objects = new Map<string, Uint8Array>();
  const removed: string[] = [];
  return {
    objects,
    removed,
    put(key: string, bytes: Uint8Array) {
      objects.set(key, bytes);
      return Promise.resolve();
    },
    remove(key: string) {
      removed.push(key);
      objects.delete(key);
      return Promise.resolve();
    },
  };
}

function transport(
  handlers: {
    page?: () => Promise<Response> | Response;
    image?: () => Promise<Response> | Response;
    lookup?: () => string[];
  } = {},
) {
  const calls: string[] = [];
  const linkTransport: LinkFetchTransport = {
    lookup: () => Promise.resolve(handlers.lookup ? handlers.lookup() : ["93.184.216.34"]),
    fetch: async (target) => {
      calls.push(target.pathname);
      if (target.pathname === "/cover.png")
        return handlers.image
          ? handlers.image()
          : new Response(png, { headers: { "content-type": "image/png" } });
      return handlers.page
        ? handlers.page()
        : new Response(html, { headers: { "content-type": "text/html" } });
    },
  };
  return { calls, linkTransport };
}

async function insertModerator(): Promise<string> {
  const id = randomUUID();
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1, $1, $1 || '@example.test', true, $1, 'moderator')`,
    [id],
  );
  return id;
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});
beforeEach(async () => {
  await pg.pool.query('truncate table "user", link_card, media_intent restart identity cascade');
});

it("returns the card, stores the lead image, and fetches once per window", async () => {
  const fake = storage();
  const net = transport();
  const deps = { db, storage: fake, linkTransport: net.linkTransport };
  const card = await resolveLinkCard(deps, url);
  expect(card).toMatchObject({ url, title: "A title", domain: "example.com" });
  expect(card?.imageUrl).toMatch(/^\/media\/link-cards\/[0-9a-f-]+\.png$/);
  expect([...fake.objects.keys()]).toEqual([card!.imageUrl!.slice("/media/".length)]);
  expect(net.calls).toEqual(["/article", "/cover.png"]);
  // The upload intent was consumed by the card row.
  expect(await pg.pool.query("select count(*)::int as n from media_intent")).toMatchObject({
    rows: [{ n: 0 }],
  });

  const again = await resolveLinkCard(deps, url);
  expect(again).toEqual(card);
  expect(net.calls).toEqual(["/article", "/cover.png"]);
});

it("serves an anonymous caller only what the cache holds", async () => {
  const fake = storage();
  const net = transport();
  const deps = { db, storage: fake, linkTransport: net.linkTransport };
  expect(await resolveLinkCard(deps, url, { fetchOnMiss: false })).toBeNull();
  expect(net.calls).toEqual([]);
  expect(await pg.pool.query("select count(*)::int as n from link_card")).toMatchObject({
    rows: [{ n: 0 }],
  });
  const member = await resolveLinkCard(deps, url);
  const before = net.calls.length;
  expect(await resolveLinkCard(deps, url, { fetchOnMiss: false })).toEqual(member);
  expect(net.calls.length).toBe(before);
});

it("caches a negative entry once per window instead of per view", async () => {
  const fake = storage();
  const net = transport({
    page: () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
  });
  const deps = { db, storage: fake, linkTransport: net.linkTransport };
  expect(await resolveLinkCard(deps, url)).toBeNull();
  expect(await resolveLinkCard(deps, url)).toBeNull();
  expect(net.calls).toEqual(["/article"]);
  expect(await pg.pool.query("select domain, title from link_card")).toMatchObject({
    rows: [{ domain: null, title: null }],
  });
});

it("keeps serving a stale card when a revalidation fails", async () => {
  const fake = storage();
  let failing = false;
  const net = transport({
    page: () =>
      failing
        ? Promise.reject(new Error("network failure"))
        : new Response(html, { headers: { "content-type": "text/html" } }),
  });
  const deps = { db, storage: fake, linkTransport: net.linkTransport };
  expect(await resolveLinkCard(deps, url)).toMatchObject({ title: "A title" });
  await pg.pool.query("update link_card set fetched_at = now() - interval '8 days'");
  failing = true;
  expect(await resolveLinkCard(deps, url)).toMatchObject({ title: "A title" });
  const row = await pg.pool.query<{ title: string | null }>("select title from link_card");
  expect(row.rows[0].title).toBe("A title");
});

it("retries our own service failure in a minute and never blanks a saved card", async () => {
  const fake = storage();
  let down = true;
  const net = transport({
    page: () =>
      down
        ? Promise.reject(new LinkServiceUnavailableError())
        : new Response(html, { headers: { "content-type": "text/html" } }),
  });
  const deps = { db, storage: fake, linkTransport: net.linkTransport };
  expect(await resolveLinkCard(deps, url)).toBeNull();
  const empty = await pg.pool.query("select fetched_at from link_card");
  expect(empty.rows).toHaveLength(1);
  expect(LINK_CARD_REFRESH_MS - LINK_CARD_RETRY_MS).toBeGreaterThan(0);

  await pg.pool.query("update link_card set fetched_at = now() - interval '8 days'");
  down = false;
  expect(await resolveLinkCard(deps, url)).toMatchObject({ title: "A title" });
  await pg.pool.query("update link_card set fetched_at = now() - interval '8 days'");
  down = true;
  expect(await resolveLinkCard(deps, url)).toMatchObject({ title: "A title" });
  expect(await pg.pool.query("select title from link_card")).toMatchObject({
    rows: [{ title: "A title" }],
  });
});

it("does not swap a saved card with an image for one without when only the image fails", async () => {
  const fake = storage();
  let imageDown = false;
  const net = transport({
    image: () =>
      imageDown
        ? Promise.reject(new LinkServiceUnavailableError())
        : new Response(png, {
            headers: { "content-type": "image/png" },
          }),
  });
  const deps = { db, storage: fake, linkTransport: net.linkTransport };
  const first = await resolveLinkCard(deps, url);
  expect(first?.imageUrl).not.toBeNull();
  await pg.pool.query("update link_card set fetched_at = now() - interval '8 days'");
  imageDown = true;
  const revalidated = await resolveLinkCard(deps, url);
  expect(revalidated?.imageUrl).toBe(first?.imageUrl);
});

it("refuses a private address before any request", async () => {
  const fake = storage();
  const net = transport({ lookup: () => ["127.0.0.1"] });
  expect(
    await resolveLinkCard({ db, storage: fake, linkTransport: net.linkTransport }, url),
  ).toBeNull();
  expect(net.calls).toEqual([]);
});

it("a refresh whose new snapshot has no image removes the previous object", async () => {
  const fake = storage();
  let withImage = true;
  const net = transport({
    page: () =>
      new Response(withImage ? html : '<meta property="og:title" content="A title">', {
        headers: { "content-type": "text/html" },
      }),
  });
  const deps = { db, storage: fake, linkTransport: net.linkTransport };
  const first = await resolveLinkCard(deps, url);
  expect(first?.imageUrl).not.toBeNull();
  await pg.pool.query("update link_card set fetched_at = now() - interval '8 days'");
  withImage = false;
  const second = await resolveLinkCard(deps, url);
  expect(second).toMatchObject({ title: "A title", imageUrl: null });
  await pg.pool.query("update media_intent set ready_at = now() - interval '1 second'");
  await cleanupMediaIntents(db, fake, `link:${url}`);
  expect(fake.objects.size).toBe(0);
});

it("purges the card during a fetch and the purge wins", async () => {
  const fake = storage();
  const moderator = await insertModerator();
  await pg.pool.query(
    `insert into link_card (id, url, domain, title, fetched_at)
     values ($1, $2, 'example.com', 'Old title', now() - interval '8 days')`,
    [randomUUID(), url],
  );
  const net = transport({
    page: async () => {
      await purgeLinkCard(db, fake, { url, actorId: moderator, reason: "Removed" });
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
  });
  const deps = { db, storage: fake, linkTransport: net.linkTransport };
  expect(await resolveLinkCard(deps, url)).toBeNull();
  const row = await pg.pool.query<{
    title: string | null;
    image_media_path: string | null;
    purged_by: string | null;
  }>("select title, image_media_path, purged_by from link_card");
  expect(row.rows[0]).toMatchObject({ title: null, image_media_path: null, purged_by: moderator });
  await pg.pool.query("update media_intent set ready_at = now() - interval '1 second'");
  await cleanupMediaIntents(db, fake);
  expect(fake.objects.size).toBe(0);
});

it("an ambiguous image PUT stores a text-only card and cleans the orphan later", async () => {
  const base = storage();
  const storageWithLostAck = {
    ...base,
    async put(key: string, bytes: Uint8Array) {
      await base.put(key, bytes);
      throw new Error("lost acknowledgement");
    },
  };
  const net = transport();
  const card = await resolveLinkCard(
    { db, storage: storageWithLostAck, linkTransport: net.linkTransport },
    url,
  );
  expect(card).toMatchObject({ title: "A title", imageUrl: null });
  expect(base.objects.size).toBe(1);
  await pg.pool.query("update media_intent set ready_at = now() - interval '1 second'");
  expect(await cleanupMediaIntents(db, base)).toEqual({ completed: 1, failed: 0 });
  expect(base.objects.size).toBe(0);
});
