import { defineConfig } from "vitest/config";

const integrationEnvironment = {
  BETTER_AUTH_SECRET: "vitest-integration-secret-at-least-32-chars",
  BETTER_AUTH_URL: "http://localhost:3001",
  WEB_ORIGIN: "http://localhost:3001",
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          root: import.meta.dirname,
          environment: "node",
          include: ["src/**/*.test.ts"],
          exclude: ["src/**/*.int.test.ts", "src/pg/**"],
        },
      },
      {
        test: {
          name: "integration",
          root: import.meta.dirname,
          environment: "node",
          include: ["src/**/*.int.test.ts"],
          exclude: ["src/pg/**"],
          // Each file has its own ephemeral workerd database; keep startup
          // bounded while running the existing integration portfolio.
          fileParallelism: false,
          testTimeout: 15_000,
          hookTimeout: 30_000,
          env: integrationEnvironment,
        },
      },
      {
        test: {
          name: "pg",
          root: import.meta.dirname,
          environment: "node",
          include: ["src/pg/**/*.test.ts"],
          fileParallelism: false,
          // GitHub's machine is about three times slower than a laptop.
          testTimeout: 180_000,
          hookTimeout: 180_000,
          env: integrationEnvironment,
        },
      },
    ],
  },
});
