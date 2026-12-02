import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { PgDatabase } from "@my-tuums/db/pg";
import { stampJoinBadgesPg } from "@my-tuums/db/pg/stamp-join-badges";
import { configureAuth, type AuthOptions } from "../index.js";
import type { AuthRateLimitStorage } from "../rate-limit-storage.js";

/**
 * The Postgres instance, for plan 002's port. It shares every option with
 * `createAuth` through `configureAuth` — only the adapter, the join-badge
 * writer and rate-limit storage differ.
 *
 * `rateLimitStorage` is REQUIRED here, not optional: the Postgres schema has no
 * `rate_limit` table (docs/postgres-design.md), so passing Better Auth's
 * database storage would fail at the first limited request. The Worker will
 * pass the Durable Object-backed storage it already builds.
 */
export interface PgAuthOptions extends Omit<AuthOptions, "db" | "rateLimitStorage"> {
  db: PgDatabase;
  rateLimitStorage: AuthRateLimitStorage;
}

export function createPgAuth({ db, rateLimitStorage, ...options }: PgAuthOptions) {
  return configureAuth({
    ...options,
    rateLimitStorage,
    database: drizzleAdapter(db, { provider: "pg" }),
    onUserCreated: (id) => stampJoinBadgesPg(db, id),
  });
}

export type PgAuth = ReturnType<typeof createPgAuth>;
