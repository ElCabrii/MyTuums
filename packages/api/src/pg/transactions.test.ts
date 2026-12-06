import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { isRetryableTransactionError, withTransactionRetry } from "./transactions.js";

/**
 * The one retry helper, against real transactions. Two transactions that lock
 * the same two rows in opposite orders deadlock; Postgres aborts one with
 * 40P01, the helper replays the WHOLE transaction, and both callers succeed.
 * A third failure and a non-retryable error are never hidden.
 */

let pgDb: PgTestDatabase;

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified) values
      ('deadlock-a', 'A', 'a@deadlock.test', true),
      ('deadlock-b', 'B', 'b@deadlock.test', true)`,
  );
});
afterAll(async () => {
  await pgDb.drop();
});

type Connection = { db: PgDatabase; release: () => void };

async function connect(): Promise<Connection> {
  const client = await pgDb.connect();
  return { db: drizzle(client, { schema: pg }), release: () => client.release(true) };
}

it("replays the deadlocked transaction so both writers succeed", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  try {
    // Both transactions take their first row, then wait for each other: the
    // barrier resolves only once both first locks are held, so each second
    // lock request closes the cycle. No fixed order -- either may lose.
    let arrived = 0;
    let announce: () => void = () => {};
    const bothArrived = new Promise<void>((resolve) => {
      announce = () => {
        arrived += 1;
        if (arrived >= 2) resolve();
      };
    });

    const run = (database: PgDatabase, first: string, second: string) =>
      withTransactionRetry(() =>
        database.transaction(async (tx) => {
          await tx.execute(sql`select id from "user" where id = ${first} for update`);
          announce();
          await bothArrived;
          await tx.execute(sql`select id from "user" where id = ${second} for update`);
        }),
      );

    const results = await Promise.allSettled([
      run(one.db, "deadlock-a", "deadlock-b"),
      run(two.db, "deadlock-b", "deadlock-a"),
    ]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
  } finally {
    one.release();
    two.release();
  }
}, 60_000);

it("gives up after the third retryable failure", async () => {
  let attempts = 0;
  await expect(
    withTransactionRetry(() => {
      attempts += 1;
      return Promise.reject(Object.assign(new Error("deadlock detected"), { code: "40P01" }));
    }),
  ).rejects.toThrow("deadlock detected");
  expect(attempts).toBe(3);
});

it("retries a driver error wrapped as the cause, as drizzle does", async () => {
  let attempts = 0;
  await expect(
    withTransactionRetry(() => {
      attempts += 1;
      if (attempts < 3) {
        return Promise.reject(
          new Error("Failed query", {
            cause: Object.assign(new Error("serialization failure"), { code: "40001" }),
          }),
        );
      }
      return Promise.resolve("ok");
    }),
  ).resolves.toBe("ok");
  expect(attempts).toBe(3);
});

it("does not retry a non-retryable error", async () => {
  let attempts = 0;
  await expect(
    withTransactionRetry(() => {
      attempts += 1;
      return Promise.reject(Object.assign(new Error("check constraint"), { code: "23514" }));
    }),
  ).rejects.toThrow("check constraint");
  expect(attempts).toBe(1);
  expect(isRetryableTransactionError(Object.assign(new Error("x"), { code: "23514" }))).toBe(false);
  expect(isRetryableTransactionError(Object.assign(new Error("x"), { code: "40P01" }))).toBe(true);
});
