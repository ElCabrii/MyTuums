import { sql } from "drizzle-orm";
import type pg from "pg";
import { withRequestDatabase } from "./request-database.js";

/**
 * Plan 003 item 8: a Worker must never start against another environment's
 * database or bucket. The deploy/grant tool writes the database row and the R2
 * object; the app only reads them. A missing or different marker refuses every
 * request with 503 (the reason stays in the logs, never in the answer).
 */
export type EnvironmentName = "preview" | "production" | "development" | "test";

export const ENVIRONMENT_MARKER_OBJECT = "environment.json";

const HOSTED_ORIGINS = new Map<string, EnvironmentName>([
  ["https://mytuums.com", "production"],
  ["https://preview.mytuums.com", "preview"],
  ["http://localhost:3001", "development"],
  ["http://localhost:5173", "development"],
]);
const ENVIRONMENTS: ReadonlySet<string> = new Set(["preview", "production", "development", "test"]);
const LOCAL_ENVIRONMENTS: ReadonlySet<EnvironmentName> = new Set(["development", "test"]);

/** Decode the marker at its boundary; anything outside the four names is missing. */
function asEnvironmentName(value: string | null | undefined): EnvironmentName | null {
  // SAFETY: the set holds exactly the union's four members, and the membership
  // check above proves the string is one of them.
  return value !== null && value !== undefined && ENVIRONMENTS.has(value)
    ? (value as EnvironmentName)
    : null;
}

/** The environment is derived from the origin the configuration already checks. */
export function environmentFromOrigin(origin: string): EnvironmentName {
  const environment = HOSTED_ORIGINS.get(origin);
  if (!environment) throw new Error("WEB_ORIGIN does not name a known environment.");
  return environment;
}

export type EnvironmentIdentityReason = "database_role_owns_schema";

export type EnvironmentIdentityResult =
  | { ok: true }
  | {
      ok: false;
      source: "database" | "bucket";
      /** True when the marker could not be read: an outage, not a wrong environment. */
      unreadable?: true;
      /** A definite refusal the operator must fix in the database. */
      reason?: EnvironmentIdentityReason;
    };

/** The app connected as a login that could change the schema. */
export class DatabaseRoleOwnsSchemaError extends Error {
  constructor() {
    super("The database login can change the schema.");
    this.name = "DatabaseRoleOwnsSchemaError";
  }
}

export class EnvironmentIdentityError extends Error {
  readonly source: "database" | "bucket";
  readonly reason: EnvironmentIdentityReason | undefined;

  constructor(source: "database" | "bucket", reason?: EnvironmentIdentityReason) {
    super("Environment identity does not match.");
    this.name = "EnvironmentIdentityError";
    this.source = source;
    this.reason = reason;
  }
}

export interface EnvironmentMarkerBucket {
  get(key: string): Promise<{ json<T = unknown>(): Promise<T> } | null>;
}

export interface EnvironmentCheckInput {
  environment: EnvironmentName;
  database: () => Promise<EnvironmentName | null>;
  bucket: () => Promise<EnvironmentName | null>;
}

/**
 * Compare each marker to this Worker's environment. A read failure counts as a
 * missing marker. Local development and tests have no hosted resources and are
 * deliberately skipped; preview and production always check.
 */
export async function checkEnvironmentIdentity(
  input: EnvironmentCheckInput,
): Promise<EnvironmentIdentityResult> {
  if (LOCAL_ENVIRONMENTS.has(input.environment)) return { ok: true };

  // Read together to shorten a cold start; the database's answer is judged first.
  const [database, bucket] = await Promise.allSettled([input.database(), input.bucket()]);
  if (database.status === "rejected") {
    if (database.reason instanceof DatabaseRoleOwnsSchemaError)
      return { ok: false, source: "database", reason: "database_role_owns_schema" };
    return { ok: false, source: "database", unreadable: true };
  }
  if (database.value !== input.environment) return { ok: false, source: "database" };
  if (bucket.status === "rejected") return { ok: false, source: "bucket", unreadable: true };
  if (bucket.value !== input.environment) return { ok: false, source: "bucket" };

  return { ok: true };
}

/**
 * One check per isolate: a definite answer (match or another environment) is
 * kept, so later requests and Workflow steps do not query again. A marker that
 * could not be read refuses only that call; the next one reads again, so a
 * brief outage cannot refuse an isolate forever.
 */
export function createEnvironmentCheck(
  run: () => Promise<EnvironmentIdentityResult>,
): () => Promise<EnvironmentIdentityResult> {
  let checked: Promise<EnvironmentIdentityResult> | undefined;
  return async () => {
    const current = (checked ??= run());
    const result = await current;
    if (!result.ok && result.unreadable && checked === current) checked = undefined;
    return result;
  };
}

/** The row is created by the migration and written only by the deploy/grant tool. */
export async function readDatabaseEnvironment(
  connectionString: string,
): Promise<EnvironmentName | null> {
  return withRequestDatabase(
    connectionString,
    async ({ db }) => {
      // One trip: the marker and whether this login could own the schema. A
      // migration login must never run the app, so refuse it as a definite
      // mismatch (the caller keeps that refusal for the isolate).
      const result = await db.execute<{
        environment: string | null;
        superuser: boolean;
        owns_relation: boolean;
        owns_function: boolean;
        creates_database: boolean;
        creates_schema: boolean;
        member_of_super: boolean;
      }>(sql`
        select
          (select environment from public.environment_identity where id) as environment,
          (select rolsuper from pg_roles where rolname = current_user) as superuser,
          exists (
            select 1 from pg_class c
            join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public'
              and c.relkind in ('r', 'p', 'S')
              -- MEMBER: a login that can SET ROLE to the owner can change the table too.
              and pg_has_role(current_user, c.relowner, 'MEMBER')
          ) as owns_relation,
          exists (
            select 1 from pg_proc p
            join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and pg_has_role(current_user, p.proowner, 'MEMBER')
          ) as owns_function,
          has_database_privilege(current_user, current_database(), 'CREATE') as creates_database,
          has_schema_privilege(current_user, 'public', 'CREATE') as creates_schema,
          exists (
            select 1 from pg_roles r
            where r.rolsuper and pg_has_role(current_user, r.oid, 'MEMBER')
          ) as member_of_super
      `);
      const row = result.rows[0];
      if (
        row?.superuser ||
        row?.owns_relation ||
        row?.owns_function ||
        row?.creates_database ||
        row?.creates_schema ||
        row?.member_of_super
      )
        throw new DatabaseRoleOwnsSchemaError();
      return asEnvironmentName(row?.environment);
    },
    { applicationName: "mytuums-identity" },
  );
}

export async function readBucketEnvironment(
  bucket: EnvironmentMarkerBucket,
): Promise<EnvironmentName | null> {
  const object = await bucket.get(ENVIRONMENT_MARKER_OBJECT);
  if (!object) return null;
  const parsed = await object.json<{ environment?: string | null }>();
  return asEnvironmentName(parsed?.environment);
}

export async function writeDatabaseEnvironment(
  client: Pick<pg.Client, "query">,
  environment: EnvironmentName,
): Promise<void> {
  await client.query(
    `insert into public.environment_identity (id, environment) values (true, $1)
     on conflict (id) do update set environment = excluded.environment`,
    [environment],
  );
}
