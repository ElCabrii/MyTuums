import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * SHA-256 over the contract sources (tests excluded), the same on every machine.
 * MyTuums runs it on its vendored copy and compares with contract-hash.json. It
 * covers the text, so the URL codec and publicationDecision() count as contract too.
 */
export function hashContract(sourceDirectory: string): string {
  const files = readdirSync(sourceDirectory)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .sort()
    .map((name) => [
      name,
      readFileSync(path.join(sourceDirectory, name), "utf8").replaceAll("\r\n", "\n"),
    ]);
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}
