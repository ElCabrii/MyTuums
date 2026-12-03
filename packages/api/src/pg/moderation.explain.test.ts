import { afterAll, beforeAll, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import * as pgSchema from "@my-tuums/db/pg/schema";
import type { PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { listModerationQueue } from "./moderation-queue.js";
import { listAuditLog } from "./moderation.js";

/**
 * 50,000 unresolved reports and 20,000 audit actions: the planner's own answer
 * for each queue half and the audit page. Times are printed, not used to change
 * the queries' results.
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
    insert into report (reporter_id, target_type, target_id, reason, created_at)
    select 'u-' || (1 + g % 500), 'post',
      (select id from post order by id limit 1 offset (g % 1000)),
      'spam', now() - (g || ' seconds')::interval
    from generate_series(1, 50000) as g
    on conflict do nothing`);
  await pgDb.pool.query(`
    insert into moderation_action (id, action, actor_id, target_type, target_id, reason, details, created_at)
    select gen_random_uuid()::text,
      case g % 3 when 0 then 'post_removed' when 1 then 'user_suspended' else 'role_changed' end,
      'u-1',
      case g % 3 when 0 then 'post' else 'user' end,
      case g % 3 when 0 then (select id from post order by id limit 1 offset (g % 1000))
        else 'u-' || (1 + g % 500) end,
      'seed', '{}'::jsonb, now() - (g || ' seconds')::interval
    from generate_series(1, 20000) as g`);
  await pgDb.pool.query(`
    insert into appeal (id, action_id, appellant_id, token_nonce, reason, status, created_at)
    select gen_random_uuid()::text, a.id, 'u-' || (1 + row_number() over () % 500),
      gen_random_uuid()::text, 'seed appeal', 'open', a.created_at
    from (select id, created_at from moderation_action order by created_at limit 5000) a
    on conflict do nothing`);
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

it("prints the queue-half plans and times", async () => {
  captured.length = 0;
  const page = await listModerationQueue(logged, { viewerId: "u-1", limit: 20 });
  expect(page.items.length).toBeGreaterThan(0);
  const queries = captured.filter(
    (entry) => entry.query.includes('from "report"') || entry.query.includes("appeal_cases"),
  );
  expect(queries.length).toBeGreaterThanOrEqual(2);
  for (const entry of queries) {
    const result = await pgDb.pool.query(`explain analyze ${entry.query}`, entry.params);
    const plan = result.rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n");
    const time = /Execution Time: ([0-9.]+)/.exec(plan)?.[1] ?? "?";
    console.log(`queue plan (${time} ms):\n${plan.split("\n").slice(0, 8).join("\n")}`);
  }
});

it("prints the audit-page plan and time", async () => {
  captured.length = 0;
  const page = await listAuditLog(logged, { viewerId: "u-1", limit: 20 });
  expect(page.items.length).toBeGreaterThan(0);
  const entry = captured.find((item) => item.query.includes('from "moderation_action"'));
  expect(entry).toBeDefined();
  const result = await pgDb.pool.query(`explain analyze ${entry!.query}`, entry!.params);
  const plan = result.rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n");
  const time = /Execution Time: ([0-9.]+)/.exec(plan)?.[1] ?? "?";
  console.log(`audit plan (${time} ms):\n${plan.split("\n").slice(0, 8).join("\n")}`);
});
