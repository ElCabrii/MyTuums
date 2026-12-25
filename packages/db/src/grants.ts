import type pg from "pg";

/**
 * The app login reads and writes rows but cannot change the schema. The
 * migration login owns the tables and runs this after every migration, so a
 * table added later is reachable without a second manual step.
 *
 * The app role must already exist: the owner creates the login in the
 * PlanetScale console (or with `CREATE ROLE ... LOGIN`), and this file never
 * sees or sets its password.
 */
const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const IDENTITY_TABLE = "environment_identity";

export function assertAppRole(role: string): string {
  if (!ROLE_NAME.test(role))
    throw new Error("The app role name is not a plain Postgres identifier.");
  return role;
}

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export interface AppGrantOptions {
  appRole: string;
}

/**
 * Idempotent: every statement grants or revokes to a final state, so a second
 * run changes nothing. Grants cover exactly what a request needs — connecting,
 * tables, sequences, functions (including the search fold) — and never the `drizzle`
 * ledger schema or write access to the read-only environment marker.
 */
export async function applyAppGrants(
  client: Pick<pg.Client, "query">,
  options: AppGrantOptions,
): Promise<void> {
  const role = quote(assertAppRole(options.appRole));
  const exists = await client.query("select 1 from pg_roles where rolname = $1", [options.appRole]);
  if (exists.rowCount === 0) {
    throw new Error(
      `The app role ${options.appRole} does not exist; create the login first, then rerun.`,
    );
  }

  await client.query("begin");
  try {
    // Explicit, so the login still connects once PUBLIC loses CONNECT.
    const current = await client.query<{ name: string }>("select current_database() as name");
    await client.query(`grant connect on database ${quote(current.rows[0].name)} to ${role}`);
    // A login that may not grant CONNECT only gets a warning, so check the result.
    const connect = await client.query<{ allowed: boolean }>(
      "select has_database_privilege($1, current_database(), 'CONNECT') as allowed",
      [options.appRole],
    );
    if (!connect.rows[0].allowed) {
      throw new Error(
        `The app role ${options.appRole} cannot connect to this database; its owner must grant CONNECT.`,
      );
    }
    await client.query(`revoke create on schema public from ${role}`);
    await client.query(`grant usage on schema public to ${role}`);
    await client.query(
      `grant select, insert, update, delete on all tables in schema public to ${role}`,
    );
    await client.query(`grant usage, select on all sequences in schema public to ${role}`);
    await client.query(`grant execute on all functions in schema public to ${role}`);

    // The marker is written only by the deploy/grant tool; the app reads it.
    const marker = await client.query<{ present: boolean }>(
      "select to_regclass('public.environment_identity') is not null as present",
    );
    if (marker.rows[0]?.present) {
      await client.query(
        `revoke insert, update, delete, truncate on public.environment_identity from ${role}`,
      );
    }

    // A migration ledger or any other non-public schema is none of the app's
    // business; revoke any earlier accidental grant and keep it out.
    const ledger = await client.query("select 1 from pg_namespace where nspname = 'drizzle'");
    if (ledger.rowCount !== 0) {
      await client.query(`revoke all on schema drizzle from ${role}`);
      await client.query(`revoke all on all tables in schema drizzle from ${role}`);
      await client.query(`revoke all on all sequences in schema drizzle from ${role}`);
      await client.query(`revoke all on all functions in schema drizzle from ${role}`);
    }

    // Future objects created by this migration login get the same access.
    await client.query(
      `alter default privileges in schema public grant select, insert, update, delete on tables to ${role}`,
    );
    await client.query(
      `alter default privileges in schema public grant usage, select on sequences to ${role}`,
    );
    await client.query(
      `alter default privileges in schema public grant execute on functions to ${role}`,
    );

    // No role defaults here: PlanetScale's migration login may not ALTER a
    // managed role. The server-side backstop is the branch's PgBouncer
    // `query_timeout` and `idle_transaction_timeout` (30 s), set with
    // `pscale branch resize --parameters` (docs/operations.md).

    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
}

export { IDENTITY_TABLE };
