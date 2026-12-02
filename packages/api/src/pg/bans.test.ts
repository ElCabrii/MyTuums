import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { createPgTestDatabase } from "@my-tuums/db/pg/testing";
import { listGameFavorites } from "./games.js";

it("hides exactly the bans D1 hides", async () => {
  const test = await createPgTestDatabase();
  try {
    await test.database
      .execute(sql`insert into "user" (id, name, email, username, banned, ban_expires) values
      ('v', 'V', 'v@x', 'viewer', false, null),
      ('a', 'A', 'a@x', 'expired', true, now() - interval '1 day'),
      ('b', 'B', 'b@x', 'stale', false, now() - interval '1 day'),
      ('c', 'C', 'c@x', 'active', true, now() + interval '1 day'),
      ('d', 'D', 'd@x', 'permanent', true, null),
      ('e', 'E', 'e@x', 'unset', null, null)`);
    const seen: Record<string, boolean> = {};
    for (const username of ["expired", "stale", "active", "permanent", "unset"])
      seen[username] = await listGameFavorites(test.database, { username, viewerId: "v" }).then(
        () => true,
        () => false,
      );
    expect(seen).toEqual({
      expired: true,
      stale: true,
      active: false,
      permanent: false,
      unset: false,
    });
  } finally {
    await test.drop();
  }
});
