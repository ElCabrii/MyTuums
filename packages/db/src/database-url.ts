/**
 * The app and jobs Workers read one secret, `DATABASE_URL`: the app login's
 * PgBouncer URL. PlanetScale's PgBouncer keeps transaction pooling on port
 * 6432, so a hosted URL must use TLS and that pooled port; port 5432 is the
 * direct connection reserved for migrations. Dev, e2e and the native harness
 * use a loopback URL and skip the hosted requirements.
 */
export class DatabaseUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseUrlError";
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function readDatabaseUrl(env: { DATABASE_URL?: string | undefined }): string {
  const value = env.DATABASE_URL;
  if (!value) throw new DatabaseUrlError("DATABASE_URL is not set.");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DatabaseUrlError("DATABASE_URL is not a valid URL.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:")
    throw new DatabaseUrlError("DATABASE_URL must be a postgres:// or postgresql:// URL.");
  if (!url.hostname || url.pathname.length <= 1)
    throw new DatabaseUrlError("DATABASE_URL must name a host and a database.");
  if (LOOPBACK_HOSTS.has(url.hostname)) return value;
  const sslmode = url.searchParams.get("sslmode");
  if (sslmode !== "require" && sslmode !== "verify-full")
    throw new DatabaseUrlError(
      "DATABASE_URL must use TLS: set sslmode=require or sslmode=verify-full.",
    );
  if ((url.port || "5432") === "5432")
    throw new DatabaseUrlError(
      "DATABASE_URL must use the pooled PgBouncer port (6432), not the direct port 5432.",
    );
  return value;
}
