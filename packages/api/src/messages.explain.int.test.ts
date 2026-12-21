import { afterAll, beforeAll, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import * as pgSchema from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { getMessageThread } from "./messages.js";
import { listNotifications } from "./notifications.js";
import { deliverPushNotifications } from "./push-delivery.js";

/**
 * 1,000 conversations, 40,000 messages and 20,000 notifications: the thread page, the
 * notifications page and the push claim each seek their index. Times are
 * printed, not asserted. The inbox and unread-badge plans are not here: their
 * tables are small enough that the planner's sequential scans win, so no index
 * is promised.
 */

let pgDb: PgTestDatabase;
const captured: { query: string; params: unknown[] }[] = [];
let logged: PgDatabase;

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  await pgDb.pool.query(`
    insert into "user" (id, name, email, email_verified, username)
    select 'u-' || g, 'User ' || g, 'u-' || g || '@example.test', true, 'u' || g
    from generate_series(1, 1001) as g`);
  await pgDb.pool.query(`
    insert into conversation (id, user_a_id, user_b_id, kind, last_message_at)
    select 'c-' || g, 'u-1', 'u-' || (g + 1), 'direct',
      now() - (g || ' minutes')::interval
    from generate_series(1, 1000) as g`);
  await pgDb.pool.query(`
    insert into conversation_participant (conversation_id, user_id, status, membership)
    select 'c-' || g, 'u-1', 'active', 'joined' from generate_series(1, 1000) as g
    union all
    select 'c-' || g, 'u-' || (g + 1), 'active', 'joined' from generate_series(1, 1000) as g`);
  await pgDb.pool.query(`
    insert into message (id, conversation_id, sender_id, body, created_at)
    select 'm-' || c || '-' || n, 'c-' || c,
      case when n % 2 = 1 then 'u-1' else 'u-' || (c + 1) end,
      'message ' || n,
      now() - ((c * 40 + n) || ' seconds')::interval
    from generate_series(1, 1000) as c cross join generate_series(1, 40) as n`);
  await pgDb.pool.query(
    `insert into session (id, user_id, expires_at, token)
     values ('s-1', 'u-1', now() + interval '1 day', 'token-1')`,
  );
  await pgDb.pool.query(`
    insert into push_subscription (id, user_id, session_id, endpoint, application_server_key)
    values ('p-1', 'u-1', 's-1', 'https://fcm.googleapis.com/fcm/send/one',
      'B${"a".repeat(86)}')`);
  await pgDb.pool.query(`
    insert into notification (id, recipient_id, actor_id, type, created_at)
    select 'n-' || g, 'u-1', 'u-2', 'follow', now() - (g || ' seconds')::interval
    from generate_series(1, 20000) as g`);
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

it("the thread page and its header seek their indexes", async () => {
  captured.length = 0;
  await getMessageThread(logged, { viewerId: "u-1", conversationId: "c-1", limit: 20 });
  const entry = captured.find((item) => item.query.includes('from "message"'));
  expect(entry).toBeDefined();
  const result = await pgDb.pool.query(`explain analyze ${entry!.query}`, entry!.params);
  const plan = result.rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n");
  console.log(`thread plan:\n${plan.split("\n").slice(0, 8).join("\n")}`);
  expect(plan).not.toMatch(/Seq Scan on message( |$)/);
});

it("the notifications page seeks notification_recipient_created_idx", async () => {
  captured.length = 0;
  const page = await listNotifications(logged, { viewerId: "u-1", limit: 20 });
  expect(page.items).toHaveLength(20);
  const entry = captured.find((item) => item.query.includes('from "notification"'));
  expect(entry).toBeDefined();
  const result = await pgDb.pool.query(`explain analyze ${entry!.query}`, entry!.params);
  const plan = result.rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n");
  console.log(`notifications plan:\n${plan.split("\n").slice(0, 8).join("\n")}`);
  expect(plan).not.toMatch(/Seq Scan on notification( |$)/);
});

it("the push claim seeks push_delivery_due_idx", async () => {
  captured.length = 0;
  await deliverPushNotifications(logged, {
    publicKey: `B${"a".repeat(86)}`,
    send: () => Promise.resolve("retry" as const),
  });
  const due = captured.find(
    (entry) => entry.query.includes('from "push_delivery"') && entry.query.includes("order by"),
  );
  const claim = captured.find(
    (entry) => entry.query.includes('update "push_delivery"') && entry.query.includes("lease"),
  );
  expect(due).toBeDefined();
  expect(claim).toBeDefined();
  for (const [label, entry] of [
    ["push due", due!],
    ["push claim", claim!],
  ] as const) {
    const result = await pgDb.pool.query(`explain analyze ${entry.query}`, entry.params);
    const plan = result.rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n");
    console.log(`${label} plan:\n${plan.split("\n").slice(0, 8).join("\n")}`);
    expect(plan, label).not.toMatch(/Seq Scan on push_delivery( |$)/);
  }
});
