import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

/**
 * Two projects, split by file name alone: `*.int.test.ts` is the integration
 * project and needs the local test server (`pnpm --filter @my-tuums/db db:test:setup`);
 * every other `*.test.ts` is a unit test and never opens a database.
 */

const integrationEnvironment = {
  BETTER_AUTH_SECRET: "vitest-integration-secret-at-least-32-chars",
  BETTER_AUTH_URL: "http://localhost:3001",
  WEB_ORIGIN: "http://localhost:3001",
  // Through PgBouncer in transaction mode, like production.
  PG_TEST_POOLED: "1",
};

// Each file owns a database and up to two pools of 10 connections, so four
// workers stay under Postgres's default of 100. A small machine still gets two:
// the files mostly wait on Postgres.
const integrationWorkers = Math.min(4, Math.max(2, availableParallelism() - 1));

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          root: import.meta.dirname,
          environment: "node",
          include: ["src/**/*.test.ts"],
          exclude: ["src/**/*.int.test.ts"],
        },
      },
      {
        test: {
          name: "integration",
          root: import.meta.dirname,
          environment: "node",
          include: ["src/**/*.int.test.ts"],
          maxWorkers: integrationWorkers,
          // Vitest requires its own group for a project with its own worker count.
          sequence: { groupOrder: 1 },
          // The CI runner is a few times slower than a laptop.
          testTimeout: 180_000,
          hookTimeout: 180_000,
          env: integrationEnvironment,
        },
      },
    ],
  },
});
