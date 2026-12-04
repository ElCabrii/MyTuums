import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

/** The committed D1 migration set. */
export const d1MigrationsFolder = fileURLToPath(new URL("../../../drizzle-d1", import.meta.url));

/** Apply every committed D1 migration to a plain SQLite database. */
export function applyD1Migrations(database: DatabaseSync): void {
  const files = readdirSync(d1MigrationsFolder)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const migration = readFileSync(join(d1MigrationsFolder, file), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim().length > 0) database.exec(statement);
    }
  }
}

/**
 * A SQLite file shaped exactly like what `wrangler d1 export` restores into,
 * for the copy tool's tests and the API's read-back check. The caller owns the
 * file and closes the returned database.
 */
export function createD1SourceFile(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  applyD1Migrations(database);
  return database;
}
