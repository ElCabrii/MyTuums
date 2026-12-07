import { defineConfig } from "drizzle-kit";

// The Postgres migration history. It starts fresh (the design says not to
// restore the old `drizzle-d1/` history) and lives beside that frozen folder,
// which only the D1-to-Postgres copy tool still reads.
export default defineConfig({
  schema: "./src/schema/index.ts",
  out: "./drizzle-pg",
  dialect: "postgresql",
});
