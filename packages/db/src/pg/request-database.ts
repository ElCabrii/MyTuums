import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema/index.js";
// Imported for its effect too: it makes counts arrive as numbers.
import "./client.js";
import type { PgDatabase } from "./client.js";

/**
 * The Worker's database boundary. One `pg.Client` per request or Workflow
 * step, created here, opened by the first query, closed in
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
  /** An ordinary handle. The first query that runs opens the connection. */
  db: PgDatabase;
  /** Closes an opened connection; a request that never queried has nothing to close. */
  close(): Promise<void>;
}

export function createRequestDatabase(
  connectionString: string,
  options: RequestDatabaseOptions = {},
): RequestDatabase {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    application_name: options.applicationName,
  });
  // A lost connection also emits "error", which would crash the process. Queries still reject.
  client.on("error", () => {});
  let opening: Promise<void> | undefined;
  let closed = false;

  const open = async () => {
    try {
      await client.connect();
    } catch (error) {
      await client.end().catch(() => {});
      // SAFETY: node-postgres sets `code` to a SQLSTATE or errno string on
      // a connection failure; anything else is not part of the contract.
      const { code } = error as { code?: string };
      throw new DatabaseConnectionError(code);
    }
  };
  // Drizzle calls only `query`, so connecting there keeps the handle an ordinary one.
  const send = client.query.bind(client);
  const lazy = Object.assign(client, {
    query: async (...args: Parameters<typeof send>) => {
      if (closed) throw new Error("This request's database is already closed.");
      await (opening ??= open());
      return send(...args);
    },
  });
  const db = drizzle(lazy, { schema });
  const begin = db.transaction.bind(db);
  let busy = false;
  // One connection holds one transaction: a second BEGIN would join the first one's work.
  db.transaction = async (run, config) => {
    if (busy) throw new Error("This request is already running a transaction.");
    busy = true;
    try {
      return await begin(run, config);
    } finally {
      busy = false;
    }
  };
  return {
    db,
    async close() {
      if (closed) return;
      closed = true;
      if (!opening) return;
      const connected = await opening.then(
        () => true,
        () => false,
      );
      if (connected) await client.end();
    },
  };
}

/**
 * Convenience for one unit of work: the callback's first query opens the
 * connection, and it is always closed.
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
