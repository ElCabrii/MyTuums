import pg from "pg";
import {
  assertToolTarget,
  confirmTargetWrite,
  PG_TOOL_ENVIRONMENTS,
  readPgEnvironments,
  resolvePgTarget,
  targetConfirmation,
  targetLabel,
  PgTargetError,
  type PgTarget,
  type PgToolEnvironment,
} from "./pg-target.js";
import { ask } from "./pg-confirm.js";
import { applyAppGrants, assertAppRole } from "../src/pg/grants.js";
import { writeDatabaseEnvironment } from "../src/pg/environment-identity.js";

/**
 * Grant the app login row access to a migrated database. Must run as the
 * migration login: it owns the tables and the default privileges it records.
 * The target comes from MIGRATION_DATABASE_URL (or DATABASE_URL), is never
 * printed, and needs a direct connection and the exact typed host.
 */
export async function runPgGrant(options: {
  target?: PgTarget;
  appRole: string;
  /** Also the environment recorded on the database marker. */
  environment: PgToolEnvironment;
  confirm?: (question: string) => Promise<string>;
  log?: (line: string) => void;
}): Promise<void> {
  assertAppRole(options.appRole);
  const target =
    options.target ??
    resolvePgTarget({
      DATABASE_URL: process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL,
    });
  if (!target.direct) {
    throw new PgTargetError(
      "Grants need a direct connection; a pooled address cannot be the migration login.",
    );
  }
  const record = assertToolTarget(options.environment, target, readPgEnvironments());
  await confirmTargetWrite(
    target,
    options.confirm ?? ask,
    targetConfirmation(options.environment, target, record),
  );

  const client = new pg.Client({ connectionString: target.url, application_name: "mytuums-grant" });
  await client.connect();
  try {
    await applyAppGrants(client, { appRole: options.appRole });
    await writeDatabaseEnvironment(client, options.environment);
    (options.log ?? console.log)(
      `Recorded environment ${options.environment} on ${targetLabel(target)}.`,
    );
    (options.log ?? console.log)(
      `Granted app access to ${targetLabel(target)} for role ${options.appRole}.`,
    );
  } finally {
    await client.end().catch(() => {});
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const args = process.argv.slice(2);
    const value = (name: string): string | undefined => {
      const prefix = `--${name}=`;
      return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
    };
    const appRole = value("app-role");
    const environment = value("environment");
    if (!appRole) {
      console.error(
        "Pass --app-role=<name>: the existing app login to grant (never its password).",
      );
      process.exitCode = 1;
    } else if (!environment || !(PG_TOOL_ENVIRONMENTS as readonly string[]).includes(environment)) {
      console.error(
        "Pass --environment=preview|production|development|test; the target and its branch are checked.",
      );
      process.exitCode = 1;
    } else {
      // SAFETY: the membership check above narrowed the string to the union.
      await runPgGrant({ appRole, environment: environment as PgToolEnvironment });
    }
  } catch (error) {
    console.error(
      error instanceof PgTargetError || error instanceof Error
        ? error.message
        : "Postgres grants failed. Check the target and the app role, then retry.",
    );
    process.exitCode = 1;
  }
}
