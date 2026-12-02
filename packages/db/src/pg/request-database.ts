import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema/index.js";
import type { PgDatabase } from "./client.js";

/**
 * The Worker's database boundary. One `pg.Client` per request or Workflow
 * step, created here, opened on the first `database()` call, closed in
 * `finally`, and never held in module scope — so two concurrent requests can
 * never share a transaction or a session setting. A request that answers
 * without touching the database opens nothing.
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

export interface RequestDatabase {
  /** Opens the connection on first call; every later call returns the same handle. */
  database(): Promise<PgDatabase>;
  /** Closes an opened connection; a request that never queried has nothing to close. */
  close(): Promise<void>;
}

export function createRequestDatabase(
  connectionString: string,
  options: RequestDatabaseOptions = {},
): RequestDatabase {
  let client: pg.Client | undefined;
  let opening: Promise<PgDatabase> | undefined;
  let closed = false;

  return {
    database() {
      if (closed) throw new Error("This request's database is already closed.");
      if (opening) return opening;
      const dialing = new pg.Client({
        connectionString,
        connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
        application_name: options.applicationName,
      });
      client = dialing;
      // A lost connection also emits "error", which would crash the process. Queries still reject.
      dialing.on("error", () => {});
      opening = (async () => {
        try {
          await dialing.connect();
          return drizzle(dialing, { schema });
        } catch (error) {
          await dialing.end().catch(() => {});
          // SAFETY: node-postgres sets `code` to a SQLSTATE or errno string on
          // a connection failure; anything else is not part of the contract.
          const { code } = error as { code?: string };
          throw new DatabaseConnectionError(code);
        }
      })();
      return opening;
    },

    async close() {
      closed = true;
      if (!client) return;
      if (opening) await opening.catch(() => {});
      const ending = client;
      client = undefined;
      await ending.end();
    },
  };
}

/**
 * Convenience for one unit of work: the callback receives the lazy handle, so
 * it chooses whether to open a connection, and the handle is always closed.
 */
export async function withRequestDatabase<T>(
  connectionString: string,
  work: (request: RequestDatabase) => Promise<T>,
  options: RequestDatabaseOptions = {},
): Promise<T> {
  const request = createRequestDatabase(connectionString, options);
  try {
    return await work(request);
  } finally {
    await request.close();
  }
}
