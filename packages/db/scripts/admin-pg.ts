import { parseArgs } from "node:util";
import { createPgDatabase, createPgPool } from "../src/pg/client.js";
import { grantFounderBadgePg } from "../src/pg/grant-founder-badge.js";
import { promoteUserPg } from "../src/pg/promote.js";
import { FounderGrantError } from "../src/grant-founder-badge.js";
import { PromotionError } from "../src/promote.js";
import { ask } from "./pg-confirm.js";
import { confirmTargetWrite, resolvePgTarget, targetLabel, PgTargetError } from "./pg-target.js";

const usage =
  "Usage: pnpm db:promote:pg <username> <moderator|staff|admin>\n       pnpm db:grant:founder:pg <username>";

/** The command body, injectable so tests can confirm a local target and stub the prompt. */
export async function runAdminCommand(args: {
  command: string;
  username: string;
  role?: string;
  target?: ReturnType<typeof resolvePgTarget>;
  confirm?: (question: string) => Promise<string>;
}): Promise<string> {
  const target = args.target ?? resolvePgTarget();
  await confirmTargetWrite(target, args.confirm ?? ask);
  const pool = createPgPool(target.url);
  const db = createPgDatabase(pool);
  try {
    return args.command === "promote" && args.role
      ? await promoteUserPg(db, args.username, args.role)
      : await grantFounderBadgePg(db, args.username);
  } finally {
    await pool.end();
  }
}

async function main() {
  const parsed = parseArgs({
    options: {},
    allowPositionals: true,
  }).positionals;
  const [command, username, role] = parsed;
  if (
    !username ||
    !(
      (command === "promote" && parsed.length === 3 && role) ||
      (command === "founder" && parsed.length === 2)
    )
  )
    throw new PgTargetError(usage);
  const target = resolvePgTarget();
  console.log(`Database: ${targetLabel(target)}`);
  console.log(`✓ ${await runAdminCommand({ command, username, role, target })}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await main();
  } catch (error) {
    console.error(
      error instanceof FounderGrantError ||
        error instanceof PromotionError ||
        error instanceof PgTargetError
        ? error.message
        : "Postgres admin command failed. Check DATABASE_URL, the selected database and applied migrations.",
    );
    process.exitCode = 1;
  }
}
