import { defineConfig } from "vitest/config";

// Two projects. `pure` holds boundary tests that never start workerd,
// Miniflare or the native platform, so they run in the fast gate. `native`
// holds the runtime and artifact fixtures; deployment bundles must be built
// before they run, and fixture entrypoints are never deployed.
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
          exclude: pure,
        },
      },
    ],
  },
});
