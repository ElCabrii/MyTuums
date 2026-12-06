import { drizzle } from "drizzle-orm/node-postgres";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import type { PgDatabase } from "@my-tuums/db/pg";
import * as schema from "@my-tuums/db/pg/schema";
import type { PgTestDatabase } from "@my-tuums/db/pg/testing";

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

/**
 * Count D1 round trips. Drizzle prepares one statement per query and executes
 * it once, so `prepare` counts a trip; a `batch` is one trip instead of its
 * statements, so it corrects the count by the statements it was handed.
 */
export function countingD1(binding: D1Database) {
  let count = 0;
  const originals = new WeakMap<object, D1PreparedStatement>();

  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind(...values: unknown[]) {
        return wrap(statement.bind(...values));
      },
      first<T = unknown>(columnName?: string) {
        return columnName === undefined ? statement.first<T>() : statement.first<T>(columnName);
      },
      run<T = unknown>() {
        return statement.run<T>();
      },
      all<T = unknown>() {
        return statement.all<T>();
      },
      raw: statement.raw.bind(statement),
    };
    originals.set(wrapped, statement);
    return wrapped;
  };

  const counted: D1Database = {
    prepare(query) {
      count += 1;
      return wrap(binding.prepare(query));
    },
    batch<T = unknown>(statements: D1PreparedStatement[]) {
      const known = statements.filter((statement) => originals.has(statement)).length;
      count += 1 - known;
      return binding.batch<T>(statements.map((statement) => originals.get(statement) ?? statement));
    },
    exec(query) {
      count += 1;
      return binding.exec(query);
    },
    dump() {
      return binding.dump();
    },
    withSession(constraint) {
      return binding.withSession(constraint);
    },
  };

  return {
    binding: counted,
    take: () => {
      const value = count;
      count = 0;
      return value;
    },
  };
}
