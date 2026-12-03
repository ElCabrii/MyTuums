import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { canViewProfileMedia } from "./profile-media-authorization.js";

/** `canViewProfileMedia` on Postgres: the owner sees both objects, everyone visible sees display, originals stay private. */

let pg: PgTestDatabase;
let db: PgDatabase;

const AVATAR = (owner: string, original = false) =>
  `avatars/${owner}/${randomUUID()}${original ? ".orig" : ""}.webp`;
const BANNER = (owner: string, original = false) =>
  `banners/${owner}/${randomUUID()}${original ? ".orig" : ""}.png`;

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});
beforeEach(async () => {
  await pg.pool.query('truncate table "user", user_block restart identity cascade');
});

describe("canViewProfileMedia", () => {
  it("lets the owner fetch both display and original", async () => {
    const id = randomUUID();
    const display = AVATAR(id);
    const original = AVATAR(id, true);
    await pg.pool.query(
      `insert into "user" (id, name, email, email_verified, username, image, image_original)
       values ($1, $1, $1 || '@example.test', true, $1, $2, $3)`,
      [id, `/media/${display}`, `/media/${original}`],
    );
    expect(await canViewProfileMedia(db, display, id)).toBe(true);
    expect(await canViewProfileMedia(db, original, id)).toBe(true);
  });

  it("lets any visible viewer fetch display but never the original", async () => {
    const id = randomUUID();
    const display = AVATAR(id);
    const original = AVATAR(id, true);
    await pg.pool.query(
      `insert into "user" (id, name, email, email_verified, username, image, image_original)
       values ($1, $1, $1 || '@example.test', true, $1, $2, $3)`,
      [id, `/media/${display}`, `/media/${original}`],
    );
    const viewer = randomUUID();
    expect(await canViewProfileMedia(db, display, viewer)).toBe(true);
    expect(await canViewProfileMedia(db, original, viewer)).toBe(false);
    expect(await canViewProfileMedia(db, display, null)).toBe(true);
    expect(await canViewProfileMedia(db, original, null)).toBe(false);
  });

  it("applies the banner slot's columns rather than the avatar's", async () => {
    const id = randomUUID();
    const banner = BANNER(id);
    await pg.pool.query(
      `insert into "user" (id, name, email, email_verified, username, banner_image)
       values ($1, $1, $1 || '@example.test', true, $1, $2)`,
      [id, `/media/${banner}`],
    );
    expect(await canViewProfileMedia(db, banner, id)).toBe(true);
    expect(await canViewProfileMedia(db, AVATAR(id), id)).toBe(false);
  });

  it("hides display from either side of a block and from an active ban", async () => {
    const id = randomUUID();
    const display = AVATAR(id);
    const blockedByOwner = randomUUID();
    const blockedOwner = randomUUID();
    await pg.pool.query(
      `insert into "user" (id, name, email, email_verified, username, image) values
         ($1, $1, $1 || '@example.test', true, $1, $2),
         ($3, $3, $3 || '@example.test', true, $3, null),
         ($4, $4, $4 || '@example.test', true, $4, null)`,
      [id, `/media/${display}`, blockedByOwner, blockedOwner],
    );
    await pg.pool.query(
      "insert into user_block (blocker_id, blocked_id) values ($1, $2), ($3, $4)",
      [id, blockedByOwner, blockedOwner, id],
    );
    expect(await canViewProfileMedia(db, display, blockedByOwner)).toBe(false);
    expect(await canViewProfileMedia(db, display, blockedOwner)).toBe(false);

    const bannedId = randomUUID();
    const bannedDisplay = AVATAR(bannedId);
    await pg.pool.query(
      `insert into "user" (id, name, email, email_verified, username, image, banned)
       values ($1, $1, $1 || '@example.test', true, $1, $2, true)`,
      [bannedId, `/media/${bannedDisplay}`],
    );
    expect(await canViewProfileMedia(db, bannedDisplay, randomUUID())).toBe(false);
  });

  it("refuses a stale key, an unknown owner and a malformed key", async () => {
    const id = randomUUID();
    await pg.pool.query(
      `insert into "user" (id, name, email, email_verified, username, image)
       values ($1, $1, $1 || '@example.test', true, $1, $2)`,
      [id, `/media/${AVATAR(id)}`],
    );
    expect(await canViewProfileMedia(db, AVATAR(randomUUID()), id)).toBe(false);
    expect(await canViewProfileMedia(db, "avatars/../secret.webp", id)).toBe(false);
    expect(await canViewProfileMedia(db, `avatars/${id}/not-a-uuid.webp`, id)).toBe(false);
  });

  it("refuses an original whose owner segment names another account", async () => {
    const id = randomUUID();
    const original = AVATAR(id, true);
    await pg.pool.query(
      `insert into "user" (id, name, email, email_verified, username, image_original)
       values ($1, $1, $1 || '@example.test', true, $1, $2)`,
      [id, `/media/${original}`],
    );
    const stranger = randomUUID();
    const forged = original.replace(`avatars/${id}/`, `avatars/${stranger}/`);
    expect(await canViewProfileMedia(db, forged, stranger)).toBe(false);
  });
});
