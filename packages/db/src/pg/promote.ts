import { sql } from "drizzle-orm";
import type { PgDatabase } from "./client.js";
import { PROMOTABLE_ROLES, PromotionError } from "../promote.js";

const BOOTSTRAP_LOCK = "mytuums_bootstrap_role";

/**
 * Bootstrap-only promotion on Postgres. The transaction advisory lock makes
 * two commands serialize, so two bootstrap runs cannot both see an empty
 * admin seat; the second sees the first admin and refuses.
 */
export async function promoteUserPg(
  db: PgDatabase,
  username: string,
  role: string,
): Promise<string> {
  if (!PROMOTABLE_ROLES.includes(role)) {
    throw new PromotionError(
      `Unknown role "${role}" — expected one of ${PROMOTABLE_ROLES.join(", ")}.`,
    );
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${BOOTSTRAP_LOCK}))`);
    const admins = await tx.execute<{ id: string }>(
      sql`select id from "user" where role = 'admin' limit 1`,
    );
    if (admins.rows.length > 0) {
      throw new PromotionError(
        "Bootstrap is complete: an admin already exists. Use the moderation desk (moderation.setRole) to change roles.",
      );
    }
    const promoted = await tx.execute<{ username: string | null; name: string | null }>(sql`
      update "user" set role = ${role}
      where username = ${username}
      returning username, name`);
    const target = promoted.rows[0];
    if (!target) throw new PromotionError(`No user with username "${username}".`);
    return `${target.username}${target.name ? ` (${target.name})` : ""} is now ${role}`;
  });
}

export { PromotionError } from "../promote.js";
