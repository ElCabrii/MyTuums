import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  effectivelyBanned,
  invisibleAuthor,
  invisibleUser,
  privatePostHidden,
  privateUserHidden,
  visibleUser,
} from "./visibility.js";

const dialect = new SQLiteSyncDialect();
const render = (fragment: SQL) => dialect.sqlToQuery(fragment);

/**
 * The visibility helpers are security filters: a changed character can
 * expose hidden content. These pin the exact SQL and bound parameters of each
 * exported helper over the default `user`/`post` tables.
 */
describe("visibility predicate SQL", () => {
  it("effectivelyBanned", () => {
    expect(render(effectivelyBanned)).toEqual({
      sql: '(\n  "user"."banned" and ("user"."ban_expires" is null or "user"."ban_expires" > cast(unixepoch(\'subsec\') * 1000 as integer))\n)',
      params: [],
    });
  });

  it("invisibleAuthor", () => {
    expect(render(invisibleAuthor("v"))).toEqual({
      sql: '(\n    (\n  "user"."banned" and ("user"."ban_expires" is null or "user"."ban_expires" > cast(unixepoch(\'subsec\') * 1000 as integer))\n)\n    or exists (\n      select 1 from "user_block"\n      where "user_block"."blocker_id" = "post"."author_id" and "user_block"."blocked_id" = ?\n    )\n    or exists (\n      select 1 from "user_block"\n      where "user_block"."blocker_id" = ? and "user_block"."blocked_id" = "post"."author_id"\n    )\n  )',
      params: ["v", "v"],
      typings: ["none", "none"],
    });
  });

  it("invisibleAuthorNull", () => {
    expect(render(invisibleAuthor(null))).toEqual({
      sql: '(\n    (\n  "user"."banned" and ("user"."ban_expires" is null or "user"."ban_expires" > cast(unixepoch(\'subsec\') * 1000 as integer))\n)\n    or exists (\n      select 1 from "user_block"\n      where "user_block"."blocker_id" = "post"."author_id" and "user_block"."blocked_id" = ?\n    )\n    or exists (\n      select 1 from "user_block"\n      where "user_block"."blocker_id" = ? and "user_block"."blocked_id" = "post"."author_id"\n    )\n  )',
      params: [null, null],
      typings: ["none", "none"],
    });
  });

  it("invisibleUser", () => {
    expect(render(invisibleUser("v"))).toEqual({
      sql: '(\n    exists (\n      select 1 from "user_block"\n      where "user_block"."blocker_id" = "user"."id" and "user_block"."blocked_id" = ?\n    )\n    or exists (\n      select 1 from "user_block"\n      where "user_block"."blocker_id" = ? and "user_block"."blocked_id" = "user"."id"\n    )\n  )',
      params: ["v", "v"],
      typings: ["none", "none"],
    });
  });

  it("invisibleUserNull", () => {
    expect(render(invisibleUser(null))).toEqual({
      sql: '(\n    exists (\n      select 1 from "user_block"\n      where "user_block"."blocker_id" = "user"."id" and "user_block"."blocked_id" = ?\n    )\n    or exists (\n      select 1 from "user_block"\n      where "user_block"."blocker_id" = ? and "user_block"."blocked_id" = "user"."id"\n    )\n  )',
      params: [null, null],
      typings: ["none", "none"],
    });
  });

  it("visibleUser", () => {
    expect(render(visibleUser("v"))).toEqual({
      sql: '(not (\n  "user"."banned" and ("user"."ban_expires" is null or "user"."ban_expires" > cast(unixepoch(\'subsec\') * 1000 as integer))\n) and not (\n    exists (\n      select 1 from "user_block"\n      where "user_block"."blocker_id" = "user"."id" and "user_block"."blocked_id" = ?\n    )\n    or exists (\n      select 1 from "user_block"\n      where "user_block"."blocker_id" = ? and "user_block"."blocked_id" = "user"."id"\n    )\n  ))',
      params: ["v", "v"],
      typings: ["none", "none"],
    });
  });

  it("privatePostHidden", () => {
    expect(render(privatePostHidden("v"))).toEqual({
      sql: '(\n    ("user"."is_private" is true or "post"."is_private" is true)\n    and "post"."author_id" <> ?\n    and not exists (\n      select 1 from "follow"\n      where "follow"."follower_id" = ? and "follow"."following_id" = "post"."author_id"\n    )\n  )',
      params: ["v", "v"],
      typings: ["none", "none"],
    });
  });

  it("privatePostHiddenNull", () => {
    expect(render(privatePostHidden(null))).toEqual({
      sql: '(\n      "user"."is_private" is true or "post"."is_private" is true\n    )',
      params: [],
    });
  });

  it("privateUserHidden", () => {
    expect(render(privateUserHidden("v"))).toEqual({
      sql: '(\n    "user"."is_private" is true\n    and "user"."id" <> ?\n    and not exists (\n      select 1 from "follow"\n      where "follow"."follower_id" = ? and "follow"."following_id" = "user"."id"\n    )\n  )',
      params: ["v", "v"],
      typings: ["none", "none"],
    });
  });

  it("privateUserHiddenNull", () => {
    expect(render(privateUserHidden(null))).toEqual({
      sql: '"user"."is_private" is true',
      params: [],
    });
  });
});
