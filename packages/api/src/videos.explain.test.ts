import { afterAll, beforeAll, expect, it } from "vitest";

import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";

import { beginMediaUpload as pgBegin } from "./media-intents.js";
import { expireStreamProcessing as pgExpireProcessing } from "./stream-processing.js";
import {
  expireStreamUploads as pgExpireUploads,
  cleanStreamUploads as pgClean,
} from "./stream-cleanup.js";
import { createJobDispatcher as pgDispatcher } from "./jobs.js";

/**
 * The planner's own answer on the design's target sizes. Times are printed,
 * not asserted; the only assertion is that each due-row claim walks an index
 * instead of the whole table, because a role or kind check that still scans
 * is the failure this test exists for.
 */

let pg: PgTestDatabase;

async function plan(statement: string): Promise<string> {
  const result = await pg.pool.query<{ "QUERY PLAN": string }>(
    `explain (analyze, buffers, format text) ${statement}`,
  );
  return result.rows.map((row) => row["QUERY PLAN"]).join("\n");
}

function assertIndexed(text: string, table: string) {
  expect(text, text).toMatch(/Index (Only )?Scan|Bitmap Index Scan/);
  expect(text, text).not.toMatch(new RegExp(`Seq Scan on (public\\.)?${table}\\b`));
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  // 50,000 videos: 1% due for each sweep, the rest live.
  await pg.pool.query(`
    insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, expires_at)
    select 'v-' || g,
      null,
      case when g % 200 = 0 then 'uploading'
        when g % 200 = 100 then 'queued'
        else (array['uploading','uploaded','processing','failed','cancelled'])[1 + g % 5] end,
      10, 'creator', null,
      case when g % 100 = 0 then now() - interval '1 minute' else now() + interval '1 day' end
    from generate_series(1, 50000) as g`);
  // 100,000 job rows: 100 due.
  await pg.pool.query(`
    insert into job_intent (id, kind, entity_id, attempts, next_attempt_at, dispatched_at)
    select 'j-' || g, 'maintenance', 'e-' || g, 0,
      case when g <= 100 then now() - interval '1 minute' else now() + interval '1 day' end,
      null
    from generate_series(1, 100000) as g`);
  // 50,000 upload intents: 50 due.
  await pg.pool.query(`
    insert into media_intent (id, scope, kind, paths, ready_at)
    select 'm-' || g, 'bulk:' || g, 'upload',
      array['/media/posts/u/' || '11111111-1111-4111-8111-' || lpad(g::text, 12, '0') || '.png'],
      case when g <= 50 then now() - interval '1 minute' else now() + interval '1 day' end
    from generate_series(1, 50000) as g`);
  // 50,000 link cards.
  await pg.pool.query(`
    insert into link_card (id, url, domain, title, fetched_at)
    select 'l-' || g, 'https://example.test/' || g, 'example.test', 'Card ' || g,
      now() - interval '8 days'
    from generate_series(1, 50000) as g`);
  await pg.pool.query(`
    insert into video_cleanup (video_id, next_attempt_at, created_at)
    select 'vc-' || g,
      case when g <= 10 then now() - interval '1 minute' else now() + interval '1 day' end,
      now() - interval '2 days'
    from generate_series(1, 50000) as g`);
  await pg.pool.query("analyze");
});

afterAll(async () => {
  await pg.drop();
});

it("the job claim walks the due index", async () => {
  const text = await plan(`select id from job_intent
    where dispatched_at is null and kind = any(array['video','maintenance'])
      and next_attempt_at <= now() order by next_attempt_at, id limit 50`);
  console.log("job claim\n" + text);
  assertIndexed(text, "job_intent");
});

it("the media cleanup claim walks the ready index", async () => {
  const text = await plan(`update media_intent
    set kind = 'cleanup', ready_at = now() + interval '5 minutes'
    where id in (select id from media_intent
      where kind in ('upload','cleanup') and ready_at <= now()
      order by ready_at, id limit 50 for update skip locked)
    returning id`);
  console.log("media cleanup claim\n" + text);
  assertIndexed(text, "media_intent");
});

it("upload expiry walks the state/expiry index", async () => {
  const text = await plan(`update video set state = 'cancelled'
    where id in (select id from video where stream_creator_id is not null
      and state in ('uploading','uploaded') and expires_at <= now()
      order by expires_at, id limit 50) returning id`);
  console.log("upload expiry\n" + text);
  assertIndexed(text, "video");
});

it("processing expiry walks the state/expiry index", async () => {
  const text = await plan(`select id from video where stream_creator_id is not null
    and state in ('queued','processing','ready') and expires_at <= now()
    order by expires_at, id limit 50`);
  console.log("processing expiry\n" + text);
  assertIndexed(text, "video");
});

it("Stream cleanup walks the next-attempt index", async () => {
  const text = await plan(`select video_id from video_cleanup
    where next_attempt_at <= now() order by next_attempt_at, video_id limit 10`);
  console.log("stream cleanup\n" + text);
  assertIndexed(text, "video_cleanup");
});

it("a link-card cache hit and a purge lock walk the url index", async () => {
  const hit = await plan(
    `select * from link_card where url = 'https://example.test/25000' limit 1`,
  );
  console.log("link card read\n" + hit);
  assertIndexed(hit, "link_card");
  const purge = await plan(
    `select * from link_card where url = 'https://example.test/25000' for update`,
  );
  console.log("link card purge lock\n" + purge);
  assertIndexed(purge, "link_card");
});
