/**
 * Generates the app-client contract artifacts from the router.
 *
 * - `packages/api/openapi.json`: the OpenAPI 3.1 document for `/api/v1`.
 * - `packages/api/client-constants.json`: the shared limits apps embed at build time.
 *
 * `pnpm --filter @my-tuums/api generate:contract` writes both (run `pnpm format`
 * afterwards); `--check` regenerates in memory and exits non-zero when either
 * committed file no longer matches the router, which is what `pnpm verify` runs.
 * The comparison is semantic, so formatting never causes drift.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { buildClientContract, CLIENT_CONSTANTS_DOCUMENT } from "../src/client-contract.js";

const openapiPath = new URL("../openapi.json", import.meta.url);
const constantsPath = new URL("../client-constants.json", import.meta.url);

const document = await buildClientContract();
const artifacts = [
  { path: openapiPath, value: document },
  { path: constantsPath, value: CLIENT_CONSTANTS_DOCUMENT },
];

if (process.argv.includes("--check")) {
  const stale = artifacts.filter(({ path, value }) => {
    let committed: unknown;
    try {
      committed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return true;
    }
    // Round-trip the generated value so both sides are plain JSON.
    return !isDeepStrictEqual(committed, JSON.parse(JSON.stringify(value)));
  });
  for (const { path } of stale) {
    console.error(`${path.pathname} is out of date with the router.`);
  }
  if (stale.length > 0) {
    console.error("Run `pnpm --filter @my-tuums/api generate:contract`, then `pnpm format`.");
    process.exit(1);
  }
  console.log("Client contract artifacts match the router.");
} else {
  for (const { path, value } of artifacts) {
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  }
  console.log("Wrote openapi.json and client-constants.json.");
}
