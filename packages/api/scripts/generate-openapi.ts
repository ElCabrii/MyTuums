import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OpenAPIHono } from "@hono/zod-openapi";
import { clientTooOldErrorSchema, restRoutes } from "../src/rest/contract.js";

/**
 * Generates packages/api/openapi.json from the REST contract
 * (packages/api/src/rest/contract.ts) — the single source of truth, so the
 * file can never drift from the routes. Run with no flag to write it;
 * `pnpm openapi:check` runs with `--check` and fails when it is out of date.
 */

const output = fileURLToPath(new URL("../openapi.json", import.meta.url));

const app = new OpenAPIHono();
app.openAPIRegistry.register("ClientTooOldError", clientTooOldErrorSchema);
app.openAPIRegistry.registerComponent("responses", "ClientTooOld", {
  description: "The native app must be updated.",
  content: {
    "application/json": { schema: { $ref: "#/components/schemas/ClientTooOldError" } },
  },
});
for (const route of restRoutes) {
  // The handlers are never called: registration is what feeds the document.
  // SAFETY: the placeholder body/status only satisfy the route's handler
  // type; nothing reads the response.
  app.openapi(route, (c) => c.json({} as never, 200 as never));
}

const document = app.getOpenAPIDocument({
  openapi: "3.1.0",
  info: {
    title: "MyTuums API",
    version: "1.0.0",
    description:
      "The REST surface of MyTuums, mounted at /api/v1. Generated from packages/api/src/rest/contract.ts; do not edit by hand. Native clients send X-MyTuums-Client: <platform>/<semver>, where platform is ios, android or desktop. The header is at most 64 characters; each MAJOR.MINOR.PATCH component has at most nine digits. Prerelease and build identifiers are allowed; build metadata is ignored and a prerelease is older than the release with the same core. Minimums are plain releases. Any /api/v1 operation may answer HTTP 426 with the ClientTooOld response; native clients must check HTTP 426 before decoding typed errors.",
  },
});

const json = `${JSON.stringify(document, null, 2)}\n`;

if (process.argv.includes("--check")) {
  const current = existsSync(output) ? readFileSync(output, "utf8") : null;
  if (current !== json) {
    console.error("openapi.json is out of date — run `pnpm openapi:generate` and commit it.");
    process.exit(1);
  }
  console.log("openapi.json is up to date.");
} else {
  writeFileSync(output, json);
  console.log(`wrote ${output} (${restRoutes.length} routes)`);
}
