import { parseArgs } from "node:util";
import pg from "pg";
import { ask } from "./confirm.js";
import {
  resolveMaintenanceEnvironment,
  type MaintenanceEnvironment,
} from "./maintenance-environment.js";
import {
  assertToolTarget,
  confirmTargetWrite,
  PgTargetError,
  resolvePgTarget,
  targetConfirmation,
  targetLabel,
  type PgTarget,
} from "./target.js";

/**
 * `pnpm db:purge-faceit --remote --environment=preview|production`: unlinks every FACEIT account,
 * for when FACEIT ends our access. It only counts until `--apply` is given and confirmed. Run it
 * before the one of MyTuums-Gaming: docs/operations.md, "If FACEIT ends our access". It prints
 * counts and never an account.
 */

const BATCH = 500;

/** The order matters: without its attempt, a sign-in in progress can publish no new link. */
const DELETIONS = [
  ["sign-ins in progress", "gaming_link_attempt"],
  // As an unlink does: post cards go by cascade, and a trigger tells Gaming of each link.
  ["linked accounts", "user_gaming_account"],
] as const;

async function countOf(client: pg.Client, from: string): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `select count(*)::int as count from ${from}`,
  );
  return rows[0]?.count ?? 0;
}

async function counts(client: pg.Client): Promise<{ text: string; total: number }> {
  const found: [string, number][] = [];
  for (const [label, table] of DELETIONS)
    found.push([`FACEIT ${label}`, await countOf(client, `${table} where provider = 'faceit'`)]);
  // A card goes with its link, so none of them can outlive the accounts.
  found.push(["CS2 matches in posts", await countOf(client, "post_match_card where game = 'cs2'")]);
  return {
    text: found.map(([label, count]) => `${label}: ${count}`).join("\n"),
    total: found.reduce((total, [, count]) => total + count, 0),
  };
}

/** Its own transaction for each batch: a run that is cut off is finished by the next one. */
async function deleteAll(client: pg.Client, table: string): Promise<number> {
  let deleted = 0;
  for (;;) {
    const { rowCount } = await client.query(
      `delete from ${table} where link_id in
         (select link_id from ${table} where provider = 'faceit' limit ${BATCH})`,
    );
    if (!rowCount) return deleted;
    deleted += rowCount;
  }
}

/** The report, and whether `--apply` left nothing. The command body, injectable so that tests can give a local target and answer the prompt. */
export async function purgeFaceit({
  environment,
  apply,
  target = resolvePgTarget(),
  confirm = ask,
}: {
  environment: MaintenanceEnvironment;
  apply: boolean;
  target?: PgTarget;
  confirm?: (question: string) => Promise<string>;
}): Promise<{ report: string; isComplete: boolean }> {
  const tool = environment === "local" ? "development" : environment;
  const record = assertToolTarget(tool, target);
  const client = new pg.Client({ connectionString: target.url });
  await client.connect();
  try {
    if (record) {
      const { rows } = await client.query<{ environment: string }>(
        "select environment from environment_identity where id",
      );
      if (rows[0]?.environment !== environment)
        throw new PgTargetError(`The database does not say it is ${environment}; refusing.`);
    }
    const found = await counts(client);
    if (!apply) {
      const report = `${found.text}\nNothing was changed. Add --apply to delete them.`;
      return { report, isComplete: true };
    }
    await confirmTargetWrite(
      target,
      (question) => confirm(`${found.text}\nThis cannot be undone. ${question}`),
      targetConfirmation(tool, target, record),
    );
    const deleted = [];
    for (const [label, table] of DELETIONS)
      deleted.push(`FACEIT ${label}: ${await deleteAll(client, table)}`);
    const left = await counts(client);
    const isComplete = left.total === 0;
    return {
      report:
        `Deleted.\n${deleted.join("\n")}\nLeft.\n${left.text}` +
        // Somebody linked an account meanwhile: Gaming is still open.
        (isComplete ? "" : "\nNot finished. Close FACEIT in Gaming, then run it again."),
      isComplete,
    };
  } finally {
    await client.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { values } = parseArgs({
      options: {
        environment: { type: "string" },
        remote: { type: "boolean", default: false },
        apply: { type: "boolean", default: false },
      },
    });
    const environment = resolveMaintenanceEnvironment(values.environment, values.remote);
    const target = resolvePgTarget();
    console.log(`Database: ${targetLabel(target)}`);
    const { report, isComplete } = await purgeFaceit({ environment, apply: values.apply, target });
    console.log(report);
    if (!isComplete) process.exitCode = 1;
  } catch (error) {
    // Only our own refusals are printed: a driver's error can hold a row.
    console.error(
      error instanceof PgTargetError
        ? error.message
        : "The purge failed. Check the options, DATABASE_URL and the login, then run it again.\n" +
            "Usage: pnpm db:purge-faceit --remote --environment=preview|production [--apply]",
    );
    process.exitCode = 1;
  }
}
