import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// Two projects. `pure` holds boundary tests that never start workerd,
// Miniflare or the native platform, so they run in the fast gate. `native`
// holds the runtime and artifact fixtures; deployment bundles must be built
// before they run, and fixture entrypoints are never deployed.
const postgres = [
  "src/development-platform.test.ts",
  "src/native-application.test.ts",
  "src/native-application-down.test.ts",
  "src/native-application-recover.test.ts",
  "src/native-load.test.ts",
  "src/native-maintenance.test.ts",
  "src/native-media-load.test.ts",
  "src/native-query-timeout.test.ts",
  "src/native-rest-media.test.ts",
  "src/native-auth-email.test.ts",
  // Better Auth runs on Postgres only, so its rate-limit test needs the database.
  "src/native-auth-rate-limit.test.ts",
  "src/native-rest-games.test.ts",
  "src/native-slow-db.test.ts",
];

const pure = [
  "src/access.test.ts",
  "src/public-heads.test.ts",
  "src/worker-document.test.ts",
  "src/worker-request-handler.test.ts",
  "src/worker-response-headers.test.ts",
  "worker/api.test.ts",
];

// Each file owns a database and starts its own workerd; four at most keeps the
// connections under Postgres's default of 100, and a small machine gets two.
const postgresWorkers = Math.min(4, Math.max(2, availableParallelism() - 1));

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "pure",
          environment: "node",
          include: pure,
        },
      },
      {
        test: {
          name: "native",
          environment: "node",
          include: ["src/**/*.test.ts"],
          exclude: [...pure, ...postgres],
        },
      },
      ...(process.env.PG_TEST === "1"
        ? [
            {
              test: {
                name: "postgres",
                environment: "node",
                include: postgres,
                maxWorkers: postgresWorkers,
                // Vitest requires its own group for a project with its own worker count.
                sequence: { groupOrder: 1 },
                testTimeout: 180_000,
                hookTimeout: 180_000,
              },
            },
          ]
        : []),
    ],
  },
});
