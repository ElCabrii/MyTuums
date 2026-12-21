import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "@my-tuums/db";
import * as schema from "@my-tuums/db/schema";
import type { PgTestDatabase } from "@my-tuums/db/testing";

/**
 * A Postgres database handle that counts round trips. Each `query` on the
 * underlying client is one trip; a transaction adds its BEGIN/COMMIT.
 */
export interface CountingPg {
  db: PgDatabase;
  take: () => number;
  close: () => void;
}

export async function countingPg(pg: PgTestDatabase): Promise<CountingPg> {
  const client = await pg.connect();
  let count = 0;
  const original = client.query.bind(client);
  // SAFETY: pg's `Client.query` is an overload set; this wrapper forwards every
  // argument unchanged and only counts the call.
  client.query = ((...args: Parameters<typeof client.query>) => {
    count += 1;
    return original(...args);
  }) as typeof client.query;

  return {
    db: drizzle(client, { schema }),
    take: () => {
      const value = count;
      count = 0;
      return value;
    },
    close: () => client.release(true),
  };
}
