import { AsyncLocalStorage } from "node:async_hooks";
import { safeErrorDetails } from "@my-tuums/observability";
import pg from "pg";
import { corkClientSocket } from "./socket-cork.js";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema/index.js";
// Imported for its effect too: it makes counts arrive as numbers.
import "./index.js";
import type { PgDatabase } from "./index.js";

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
  /**
   * How long one query may take before it is cut off. Defaults to 10 seconds.
   * Enforced client-side by node-postgres. The hosted backstop is the
   * PlanetScale PgBouncer `query_timeout` (30 s); no session setting is sent
   * when a connection opens: a transaction pool may reuse the socket for
   * another client. A query that hits this limit
   * closes its connection and reports `DatabaseConnectionError`, the same
   * outage the app answers for a stopped database.
   */
  queryTimeoutMillis?: number;
  /** Shows up in `pg_stat_activity`; useful for tests and diagnostics. */
  applicationName?: string;
  /**
   * Wraps each query, opening the connection included. `operation` is the
   * statement's verb, such as "select", never its SQL. It must return what
   * `run` returns and rethrow what it throws.
   */
  onQueryTrace?: <T>(operation: string, run: () => Promise<T>) => Promise<T>;
}

/** Only a scope runs background tasks: `withRequestDatabase` awaits all its work. */
export interface RequestScopeOptions extends RequestDatabaseOptions {
  /**
   * Receives what a background task rejected with. It may hold personal data:
   * log only its class and codes. Without it, exactly those are logged as
   * `background_task_failed`.
   */
  onBackgroundError?: (cause: unknown) => void;
}

/** The app's limit; jobs pass a longer one. */
export const DEFAULT_QUERY_TIMEOUT_MILLIS = 10_000;

/** The subset of a driver error this boundary reads. */
interface QueryFailure {
  code?: string;
  message?: string;
}

/** True for the two ways a query can be cut off: server statement_timeout and the client read timer. */
function queryTimeoutCode(error: QueryFailure): string | undefined {
  if (error.code === "57014") return error.code; // canceling statement due to statement timeout
  if (error.message === "Query read timeout") return "ETIMEDOUT";
  return undefined;
}

/** A driver error as the two fields above, without trusting the rest of the object. */
function queryFailure(error: Error): QueryFailure {
  const code = "code" in error ? String(error.code) : undefined;
  return { code, message: error.message };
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
 * A failed statement with no SQL or parameter values in its message. Drizzle's
 * own wrapper embeds both, so every prepared query is rewrapped; the SQLSTATE
 * stays on `code`, and the original error is a non-enumerable cause.
 */
export class DatabaseQueryError extends Error {
  readonly code: string | undefined;

  constructor(code: string | undefined) {
    super(`Database query failed${code === undefined ? "" : ` (${code})`}.`);
    this.name = "DatabaseQueryError";
    this.code = code;
  }
}

/** A bound value or the driver's result; the wrapper only passes both through. */
type QueryParameter = string | number | boolean | bigint | Date | Uint8Array | null;
type QueryOutcome = { readonly rows: readonly QueryParameter[] };

/** Walk to the driver's innermost error, keeping its code and nothing printable. */
function queryError(error: Error): DatabaseQueryError {
  let current = error;
  let code: string | undefined;
  while (true) {
    if (code === undefined && "code" in current) {
      const value = current.code;
      if (value !== undefined) {
        // SAFETY: node-postgres sets `code` to a SQLSTATE or errno string.
        code = value as string;
      }
    }
    const cause = current.cause;
    if (!(cause instanceof Error)) break;
    current = cause;
  }
  const sanitized = new DatabaseQueryError(code);
  Object.defineProperty(sanitized, "cause", { value: current, enumerable: false });
  return sanitized;
}

interface PreparedQuery {
  queryWithCache(
    queryString: string,
    params: readonly QueryParameter[],
    run: () => Promise<QueryOutcome>,
  ): Promise<QueryOutcome>;
}

interface PreparedQuerySession {
  prepareQuery(...args: QueryParameter[]): PreparedQuery;
}

/** Drizzle puts `<SQL> params: <values>` in its error message; strip it once here. */
function hideQueryDetails(db: PgDatabase): void {
  // SAFETY: NodePgDatabase keeps its NodePgSession on `session`; the public type omits it.
  const session = (db as PgDatabase & { session: PreparedQuerySession }).session;
  const prepare = session.prepareQuery.bind(session);
  session.prepareQuery = (...args: QueryParameter[]) => {
    const prepared = prepare(...args);
    const run = prepared.queryWithCache.bind(prepared);
    prepared.queryWithCache = async (queryString, params, query) => {
      try {
        return await run(queryString, params, query);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw queryError(error);
      }
    };
    return prepared;
  };
}

export interface RequestDatabase {
  /** An ordinary handle. The first query that runs opens the connection. */
  db: PgDatabase;
  /** Closes an opened connection; a request that never queried has nothing to close. */
  close(): Promise<void>;
}

const SQL_VERB =
  /^\s*(begin|commit|delete|insert|release|rollback|savepoint|select|set|update|with)\b/i;

/** The statement's verb from a fixed list, so no other SQL text can reach a trace. */
function queryOperation(query: string | { text: string }): string {
  const text = query instanceof Object ? query.text : query;
  return SQL_VERB.exec(text)?.[1].toLowerCase() ?? "query";
}

/** A task nobody awaits: its failure is reported here or never seen. */
function reportBackgroundError(
  cause: unknown,
  report: RequestScopeOptions["onBackgroundError"],
): void {
  try {
    if (report) return report(cause);
    const { errorClass, dbCode } = safeErrorDetails(cause);
    console.error({ event: "background_task_failed", errorClass, dbCode });
  } catch {
    // Reporting cannot keep the request's connection open.
  }
}

/** One request's connection: opened by its first query, with at most one transaction at a time. */
function createConnection(connectionString: string, options: RequestDatabaseOptions) {
  const queryTimeoutMillis = options.queryTimeoutMillis ?? DEFAULT_QUERY_TIMEOUT_MILLIS;
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    // The backstop: node-postgres rejects a query this many milliseconds after
    // asking, even when the server never answers.
    query_timeout: queryTimeoutMillis,
    application_name: options.applicationName,
    // Lets a transaction's BEGIN and its first statement share one round trip.
    pipeline: true,
  });
  // A lost connection also emits "error", which would crash the process. Queries still reject.
  client.on("error", () => {});
  // In Workers a query with parameters would otherwise wait ~40 ms (socket-cork.ts).
  corkClientSocket(client);
  let opening: Promise<void> | undefined;
  let closed = false;
  let busy = false;
  /** A BEGIN not sent yet: it leaves in one write with the statement after it. */
  let begin: Parameters<pg.Client["query"]> | undefined;

  const send = async (...args: Parameters<pg.Client["query"]>) => {
    if (!begin) return Promise.resolve(client.query(...args));
    const { stream } = client.connection;
    stream.cork();
    const begun = Promise.resolve(client.query(...begin));
    const answered = Promise.resolve(client.query(...args));
    stream.uncork();
    begin = undefined;
    const [, result] = await Promise.all([begun, answered]);
    return result;
  };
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
  const runQuery = async (...args: Parameters<pg.Client["query"]>) => {
    if (closed) throw new Error("This request's database is already closed.");
    // Before a BEGIN is held, or it would carry off a query still waiting for this.
    await (opening ??= open());
    if (queryOperation(args[0]) === "begin") {
      begin = args;
      return undefined;
    }
    try {
      // The overload set types a spread call as the callback form; at
      // runtime Drizzle always awaits the returned promise.
      return await send(...args);
    } catch (error) {
      const code = error instanceof Error ? queryTimeoutCode(queryFailure(error)) : undefined;
      if (code === undefined) throw error;
      // The client stops waiting. The server query keeps running until it
      // finishes or PgBouncer's 30 s `query_timeout` cancels it; destroying
      // the socket leaves no reusable connection behind.
      closed = true;
      await client.end().catch(() => {});
      throw new DatabaseConnectionError(code);
    }
  };
  return {
    query(...args: Parameters<pg.Client["query"]>) {
      const trace = options.onQueryTrace;
      return trace ? trace(queryOperation(args[0]), () => runQuery(...args)) : runQuery(...args);
    },
    /** One connection holds one transaction: a second BEGIN would join the first one's work. */
    async exclusive<T>(run: () => Promise<T>): Promise<T> {
      if (busy) throw new Error("This request is already running a transaction.");
      busy = true;
      try {
        return await run();
      } finally {
        busy = false;
      }
    },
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

type Connection = ReturnType<typeof createConnection>;

/** An ordinary Drizzle handle whose queries run on whichever connection `current` names. */
function handleOver(current: () => Connection): PgDatabase {
  // Drizzle calls only `query` on a client that is not a pool; this one never connects.
  const client = Object.assign(new pg.Client(), {
    query: async (...args: Parameters<pg.Client["query"]>) => current().query(...args),
  });
  const db = drizzle(client, { schema });
  hideQueryDetails(db);
  const begin = db.transaction.bind(db);
  db.transaction = async (run, config) => current().exclusive(() => begin(run, config));
  return db;
}

export function createRequestDatabase(
  connectionString: string,
  options: RequestDatabaseOptions = {},
): RequestDatabase {
  const connection = createConnection(connectionString, options);
  return { db: handleOver(() => connection), close: () => connection.close() };
}

export type WaitUntil = (promise: Promise<unknown>) => void;

/**
 * One database handle for the whole isolate and one connection per request.
 * A query finds its own request's connection, so services and auth are built
 * once, yet two requests can never share a transaction. A query outside a
 * request is refused.
 */
export function createRequestScope(connectionString: string, options: RequestScopeOptions = {}) {
  const storage = new AsyncLocalStorage<{ connection: Connection; track: WaitUntil }>();
  const running = () => {
    const request = storage.getStore();
    if (!request) throw new Error("A database query or background task ran outside a request.");
    return request;
  };
  const current = () => running().connection;
  return {
    db: handleOver(current),
    /** Identifies the running request, to remember something for exactly as long as it lives. */
    current: (): object => current(),
    /** Adds a background task to the running request, for services built once per isolate. */
    waitUntil: (promise: Promise<unknown>): void => running().track(promise),
    /** Runs one request. Its connection closes after the answer and every background task. */
    async run<T>(work: (waitUntil: WaitUntil) => Promise<T>, waitUntil?: WaitUntil): Promise<T> {
      const connection = createConnection(connectionString, options);
      const tasks = new Set<Promise<void>>();
      const track: WaitUntil = (promise) => {
        const task = promise
          .then(
            () => {},
            (cause: unknown) => reportBackgroundError(cause, options.onBackgroundError),
          )
          .finally(() => tasks.delete(task));
        tasks.add(task);
      };
      const finish = async () => {
        // A task may start another one.
        while (tasks.size > 0) await Promise.all(tasks);
        await connection.close();
      };
      const answer = storage.run({ connection, track }, async () => work(track));
      const finished = answer.then(finish, finish);
      // Registered before the answer is ready: when a client's connection is
      // reset, workerd drops whatever `waitUntil` does not hold, and then no
      // `finally` in the request runs.
      waitUntil?.(finished);
      try {
        return await answer;
      } finally {
        if (!waitUntil) await finished;
      }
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
