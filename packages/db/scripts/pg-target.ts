/**
 * The one place a Postgres maintenance command reads its target. The
 * connection string comes only from `DATABASE_URL`; the URL itself is never
 * printed, and a write must be confirmed by typing the host exactly.
 */
export class PgTargetError extends Error {}

const SAFE_PARAMETERS = new Set([
  "sslmode",
  "sslrootcert",
  "application_name",
  "connect_timeout",
  "pgbouncer",
  "pool_mode",
  "connection_limit",
]);

export interface PgTarget {
  url: string;
  host: string;
  database: string;
  /** False for a Hyperdrive/pooler address, which cannot hold a session lock. */
  direct: boolean;
}

export function resolvePgTarget(env: NodeJS.ProcessEnv = process.env): PgTarget {
  const url = env.DATABASE_URL;
  if (!url) {
    throw new PgTargetError(
      "Set DATABASE_URL to the Postgres database this command may touch; no target is guessed.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PgTargetError("DATABASE_URL is not a valid connection string.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new PgTargetError("DATABASE_URL must be a postgres:// or postgresql:// address.");
  }
  if (!parsed.hostname || parsed.pathname.length <= 1) {
    throw new PgTargetError("DATABASE_URL must name a host and a database.");
  }
  const search = parsed.searchParams;
  // pg reads `host`, `port` and `user` from the query, so the confirmed host could be a decoy.
  for (const name of search.keys()) {
    if (!SAFE_PARAMETERS.has(name)) {
      throw new PgTargetError(`DATABASE_URL must not contain the parameter "${name}".`);
    }
  }
  const pooled =
    /hyperdrive|pooler|pgbouncer/iu.test(parsed.hostname) ||
    // PlanetScale serves its shared connections (PgBouncer) on this port of the same host.
    parsed.port === "6432" ||
    search.has("pgbouncer") ||
    search.has("pool_mode") ||
    search.get("connection_limit") !== null;
  return {
    url,
    host: parsed.hostname,
    database: decodeURIComponent(parsed.pathname.slice(1)),
    direct: !pooled,
  };
}

/** The one line a command may print: host and database, never credentials. */
export function targetLabel(target: PgTarget): string {
  return `${target.host}/${target.database}`;
}

/**
 * A write names its host and requires the operator to type that host back.
 * The CLI passes a readline prompt; tests pass a stub.
 */
export async function confirmTargetWrite(
  target: PgTarget,
  confirm: (question: string) => Promise<string>,
): Promise<void> {
  const answer = await confirm(
    `Write to ${targetLabel(target)}? Type the host "${target.host}" to confirm: `,
  );
  if (answer.trim() !== target.host) {
    throw new PgTargetError("Confirmation did not match the database host; nothing was written.");
  }
}
