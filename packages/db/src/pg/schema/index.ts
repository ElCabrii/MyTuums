// Barrel for the Postgres schema half: ./auth.ts is copied from the Better Auth
// CLI's pg-adapter output (see its header) and ./app.ts is hand-written from
// docs/postgres-design.md. drizzle.pg.config.ts points at this file.
export * from "./auth.js";
export * from "./app.js";
