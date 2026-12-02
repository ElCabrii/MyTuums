import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema/index.js";
import type { PgDatabase } from "./client.js";

/**
 * The Worker's database boundary. One `pg.Client` per request or Workflow
 * step: created here, opened when the caller enters (its first database use),
 * closed in `finally`, and never held in module scope — so two concurrent
 * requests can never share a transaction or a session setting.
 *
 * `connectionTimeoutMillis` bounds a hung TCP/TLS dial; without it a request
 * could sit on a black-holed host until the platform timeout.
 */
export interface RequestDatabaseOptions {
  /** How long `connect()` may take. Defaults to 5 seconds. */
  connectionTimeoutMillis?: number;
  /** Shows up in `pg_stat_activity`; useful for tests and diagnostics. */
  applicationName?: string;
}

/**
 * A connection failure with the driver's code and nothing secret. node-postgres
 * embeds host, port and sometimes the user in its own message; the connection
 * string may carry a password, so it must never reach a log or a response.
 */
export class DatabaseConnectionError extends Error {
  readonly code: string | undefined;

  constructor(code: string | undefined) {
    super(`Database connection failed${code === undefined ? "" : ` (${code})`}.`);
    this.name = "DatabaseConnectionError";
    this.code = code;
  }
}

/**
 * Run `work` against a fresh connection and always close it.
 *
 * The caller's function receives the Drizzle handle; the client itself stays
 * private so nothing outside can end it early or reuse it. Every invocation
 * opens its own client, including two calls in the same request — that is
 * deliberately not guarded, because the guard the app needs is "never share
 * across requests", not "never more than one per request".
 */
export async function withRequestDatabase<T>(
  connectionString: string,
  work: (db: PgDatabase) => Promise<T>,
  options: RequestDatabaseOptions = {},
): Promise<T> {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    application_name: options.applicationName,
  });

  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => {});
    // SAFETY: node-postgres sets `code` to a SQLSTATE or errno string on a
    // connection failure; anything else is not part of the driver contract.
    const { code } = error as { code?: string };
    throw new DatabaseConnectionError(code);
  }

  try {
    return await work(drizzle(client, { schema }));
  } finally {
    await client.end();
  }
}
