import { createPgTestDatabase } from "@my-tuums/db/pg/testing";
import { E2E_PG_DATABASE } from "./constants.js";
import { e2eStore } from "./support/platform.js";

/**
 * Drop the run's Postgres database after the suite, including a failed run.
 * Playwright runs this on Ctrl+C too; the server also drops on a clean signal.
 * Creating from the template first force-drops any leftover of the same name.
 */
export default async function globalTeardown(): Promise<void> {
  if (e2eStore !== "pg") return;
  const database = await createPgTestDatabase(E2E_PG_DATABASE);
  await database.drop();
}
