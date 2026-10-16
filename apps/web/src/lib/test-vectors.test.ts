import { readFile, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { buildTestVectors } from "@/lib/test-vectors";

const directory = new URL("../../test-vectors/", import.meta.url);

// The checked-in vectors are what the native apps test against: they must be
// exactly what this code computes. `pnpm --filter @my-tuums/web vectors`
// regenerates them after an intended change to one of the rules.
it.each(Object.entries(buildTestVectors()))(
  "test-vectors/%s.json matches the web implementation",
  async (name, vectors) => {
    const file = new URL(`${name}.json`, directory);
    const expected = `${JSON.stringify(vectors, null, 2)}\n`;
    if (process.env.UPDATE_TEST_VECTORS === "1") await writeFile(file, expected);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(vectors);
  },
);
