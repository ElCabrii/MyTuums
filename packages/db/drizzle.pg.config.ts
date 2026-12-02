import { defineConfig } from "drizzle-kit";

// The Postgres migration history. It starts fresh (the design says not to
// restore the old, incomplete `drizzle/` history) and lives beside the frozen
// D1 folder until plan 003 swaps the app over.
export default defineConfig({
  schema: "./src/pg/schema/index.ts",
  out: "./drizzle-pg",
  dialect: "postgresql",
});
