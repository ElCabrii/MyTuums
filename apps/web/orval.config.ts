import { defineConfig } from "orval";

/**
 * Generates `src/api/generated/` (typed TanStack Query options over the REST
 * client) from the committed OpenAPI file. Regenerate with
 * `pnpm --filter @my-tuums/web api:generate` after `pnpm openapi:generate`;
 * the output is committed and excluded from lint/format (generator-owned).
 */
export default defineConfig({
  games: {
    input: "../../packages/api/openapi.json",
    output: {
      mode: "split",
      target: "./src/api/generated/games.ts",
      schemas: { path: "./src/api/generated/model", mode: "single" },
      client: "react-query",
      httpClient: "fetch",
      clean: true,
      override: {
        mutator: { path: "./src/api/rest-client.ts", name: "restFetch" },
        fetch: { includeHttpResponseReturnType: false },
      },
    },
  },
});
