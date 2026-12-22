import path from "node:path";
import { compile } from "@inlang/paraglide-js";

const web = path.resolve(import.meta.dirname, "../..");

/**
 * The tests' own copy of the compiled messages, as one module per locale. The
 * build's copy in `src/paraglide` is one module per message, which keeps the
 * bundle small but costs every test file more than a thousand module loads.
 * Under `node_modules` so no tool lints, formats or commits it.
 */
export const TEST_MESSAGES_DIR = path.join(web, "node_modules/.paraglide-test");

export default async function setup(): Promise<void> {
  await compile({
    project: path.join(web, "project.inlang"),
    outdir: TEST_MESSAGES_DIR,
    outputStructure: "locale-modules",
  });
}
