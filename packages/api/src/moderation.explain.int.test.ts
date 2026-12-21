import { afterAll, beforeAll, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import * as pgSchema from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { listAuditLog } from "./moderation.js";

/**
 * 5,000 audit actions: the audit page walks the created-at index instead of
 * sorting the log. The queue halves are not here: they aggregate every open
 * report and appeal, so the planner scans them and no index is promised.
 */

let pgDb: PgTestDatabase;
const captured: { query: string; params: unknown[] }[] = [];
let logged: PgDatabase;

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  await pgDb.pool.query(`
    insert into "user" (id, name, email, email_verified, username, role)
    select 'u-' || g, 'User ' || g, 'u-' || g || '@example.test', true, 'u' || g,
      case when g = 1 then 'admin' else 'user' end
    from generate_series(1, 500) as g`);
  await pgDb.pool.query(`
    insert into post (id, author_id, content)
    select gen_random_uuid()::text, 'u-' || (1 + g % 500), 'post ' || g
    from generate_series(1, 1000) as g`);
  await pgDb.pool.query(`
    insert into moderation_action (id, action, actor_id, target_type, target_id, reason, details, created_at)
    select gen_random_uuid()::text,
      case g % 3 when 0 then 'post_removed' when 1 then 'user_suspended' else 'role_changed' end,
      'u-1',
      case g % 3 when 0 then 'post' else 'user' end,
      case g % 3 when 0 then (select id from post order by id limit 1 offset (g % 1000))
        else 'u-' || (1 + g % 500) end,
      'seed', '{}'::jsonb, now() - (g || ' seconds')::interval
    from generate_series(1, 5000) as g`);
  await pgDb.pool.query("analyze");
  logged = drizzle(pgDb.pool, {
    schema: pgSchema,
    logger: {
      logQuery(query, params) {
        captured.push({ query, params: params ?? [] });
      },
    },
  });
});

afterAll(async () => {
  await pgDb.drop();
});

it("the audit page walks moderation_action_created_idx", async () => {
  captured.length = 0;
  const page = await listAuditLog(logged, { viewerId: "u-1", limit: 20 });
  expect(page.items.length).toBeGreaterThan(0);
  const entry = captured.find((item) => item.query.includes('from "moderation_action"'));
  expect(entry).toBeDefined();
  const result = await pgDb.pool.query(`explain analyze ${entry!.query}`, entry!.params);
  const plan = result.rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n");
  expect(plan).toMatch(/Index (Only )?Scan( Backward)? using moderation_action_created_idx/);
  expect(plan).not.toMatch(/Seq Scan on moderation_action\b/);
});
