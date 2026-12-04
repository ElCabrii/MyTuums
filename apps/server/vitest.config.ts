import { defineConfig } from "vitest/config";

// Two projects. `pure` holds boundary tests that never start workerd,
// Miniflare or the native platform, so they run in the fast gate. `native`
// holds the runtime and artifact fixtures; deployment bundles must be built
// before they run, and fixture entrypoints are never deployed.
const postgres = [
  "src/development-pg.test.ts",
  "src/native-application-pg.test.ts",
  "src/native-application-pg-down.test.ts",
  "src/native-application-pg-recover.test.ts",
  "src/native-load-pg.test.ts",
  "src/native-maintenance-pg.test.ts",
  "src/native-media-load-pg.test.ts",
  "src/native-query-timeout-pg.test.ts",
  "src/native-slow-db-pg.test.ts",
];

const pure = [
  "src/access.test.ts",
  "src/public-heads.test.ts",
  "src/worker-document.test.ts",
  "src/worker-request-handler.test.ts",
  "src/worker-response-headers.test.ts",
  "worker/api.test.ts",
];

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
                fileParallelism: false,
                testTimeout: 180_000,
                hookTimeout: 180_000,
              },
            },
          ]
        : []),
    ],
  },
});
