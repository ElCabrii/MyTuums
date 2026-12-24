import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/**
 * The one place a Postgres maintenance command reads its target. The
 * connection string comes only from `DATABASE_URL`; the URL itself is never
 * printed, and a write must be confirmed by typing the exact target.
 *
 * Preview and production share a host; PlanetScale routes by the branch id
 * after the dot in the login (`<role>.<branch>`). A direct connection alone is
 * therefore not enough to tell them apart, so the hosted checks compare both
 * the host and the branch recorded in `pg-environments.json`.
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
  /** False for a pooled PgBouncer address, which cannot hold a session lock. */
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

export type HostedEnvironment = "preview" | "production";
export type PgToolEnvironment = HostedEnvironment | "development" | "test";

export const PG_TOOL_ENVIRONMENTS = ["preview", "production", "development", "test"] as const;

export function isPgToolEnvironment(value: string | undefined): value is PgToolEnvironment {
  return PG_TOOL_ENVIRONMENTS.some((environment) => environment === value);
}

const environmentsFile = fileURLToPath(new URL("../pg-environments.json", import.meta.url));

const environmentRecordSchema = z.object({
  host: z.string().min(1),
  /** PlanetScale's branch id: the part after the dot in a login's user name. */
  branch: z.string().min(1),
  appRole: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
});
export type PgEnvironment = z.infer<typeof environmentRecordSchema>;

const environmentsSchema = z.object({
  preview: environmentRecordSchema,
  production: environmentRecordSchema,
});
export type PgEnvironments = z.infer<typeof environmentsSchema>;

export function readPgEnvironments(path = environmentsFile): PgEnvironments {
  return environmentsSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export const UNRECORDED_HOST_PREFIX = "<record";

export function isRecordedHost(host: string): boolean {
  return host.length > 0 && !host.startsWith(UNRECORDED_HOST_PREFIX);
}

/** Core's database on every hosted branch. The preview branch also holds `mytuums_gaming`. */
const HOSTED_DATABASE = "postgres";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * The hosted target must match the recorded host, be direct, carry the recorded
 * branch id in its login and name Core's own database. The password is never
 * read or shown.
 */
export function assertHostedTarget(
  environment: HostedEnvironment,
  target: PgTarget,
  record: PgEnvironment,
): void {
  if (!isRecordedHost(record.host)) {
    throw new PgTargetError(
      `The ${environment} host is not recorded in packages/db/pg-environments.json; fill it before running this command.`,
    );
  }
  if (!target.direct) {
    throw new PgTargetError(
      "The target must be a direct connection; a pooled address cannot run migrations, grants or a copy.",
    );
  }
  if (target.host !== record.host) {
    throw new PgTargetError(
      `The target does not point at the recorded ${environment} host; refusing.`,
    );
  }
  if (!isRecordedHost(record.branch)) {
    throw new PgTargetError(
      `The ${environment} PlanetScale branch id is not recorded in packages/db/pg-environments.json; fill it before running this command.`,
    );
  }
  const user = decodeURIComponent(new URL(target.url).username);
  if (!user.endsWith(`.${record.branch}`)) {
    throw new PgTargetError(
      `The target's login is not for the recorded ${environment} branch; refusing.`,
    );
  }
  if (target.database !== HOSTED_DATABASE) {
    throw new PgTargetError(
      `The target must name the ${HOSTED_DATABASE} database, not another one on the ${environment} branch; refusing.`,
    );
  }
}

/** Development and test tools never leave the machine. */
export function assertLoopbackTarget(environment: PgToolEnvironment, target: PgTarget): void {
  if (!LOOPBACK_HOSTS.has(target.host)) {
    throw new PgTargetError(`The ${environment} environment only runs against loopback Postgres.`);
  }
}

/** The host and branch check every destructive tool shares with the deploy. */
export function assertToolTarget(
  environment: PgToolEnvironment,
  target: PgTarget,
  environments: PgEnvironments = readPgEnvironments(),
): PgEnvironment | undefined {
  if (environment === "preview" || environment === "production") {
    const record = environments[environment];
    assertHostedTarget(environment, target, record);
    return record;
  }
  assertLoopbackTarget(environment, target);
  return undefined;
}

/**
 * The exact phrase the operator types. Hosted targets need the branch id, not
 * just the shared host, and the password is never part of it.
 */
export function targetConfirmation(
  environment: PgToolEnvironment,
  target: PgTarget,
  record?: PgEnvironment,
): string {
  return record ? `${environment} ${record.branch}` : target.host;
}

/**
 * A write names its target and requires the operator to type the expected
 * phrase back. The CLI passes a readline prompt; tests pass a stub.
 */
export async function confirmTargetWrite(
  target: PgTarget,
  confirm: (question: string) => Promise<string>,
  expected = target.host,
): Promise<void> {
  const answer = await confirm(`Write to ${targetLabel(target)}? Type "${expected}" to confirm: `);
  if (answer.trim() !== expected) {
    throw new PgTargetError("Confirmation did not match the database target; nothing was written.");
  }
}
