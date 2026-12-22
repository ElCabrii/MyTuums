import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "@my-tuums/db";
import * as schema from "@my-tuums/db/schema";
import type { PgTestDatabase } from "@my-tuums/db/testing";

/**
 * A Postgres database handle that counts round trips. Each `query` on the
 * underlying client is one trip; a transaction adds its BEGIN/COMMIT.
 * `overlaps` counts queries sent while another was still running: a request has
 * one connection, so they only queue, and pg 9 refuses them.
 */
export interface CountingPg {
  db: PgDatabase;
  take: () => number;
  overlaps: () => number;
  close: () => void;
}

export async function countingPg(pg: PgTestDatabase): Promise<CountingPg> {
  const client = await pg.connect();
  let count = 0;
  let running = 0;
  let overlaps = 0;
  const original = client.query.bind(client);
  // SAFETY: pg's `Client.query` is an overload set; this wrapper forwards every
  // argument unchanged and only counts the call. Drizzle always takes the promise.
  client.query = (async (...args: Parameters<typeof client.query>) => {
    count += 1;
    if (running > 0) overlaps += 1;
    running += 1;
    try {
      return await Promise.resolve(original(...args));
    } finally {
      running -= 1;
    }
  }) as typeof client.query;

  return {
    db: drizzle(client, { schema }),
    take: () => {
      const value = count;
      count = 0;
      return value;
    },
    overlaps: () => overlaps,
    close: () => client.release(true),
  };
}
