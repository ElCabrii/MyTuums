import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { hashContract } from "../scripts/contract-hash.js";
import { CONTRACT_VERSION } from "../src/index.js";

/** The reviewed contract. It changes only with a new copy from MyTuums-Gaming. */
const REVIEWED = {
  version: "1.8.0",
  sha256: "bee125d0919dc67cf4f3e36ec88baec55ba6a5bc1f7705da84d48adad9589207",
};

const root = path.dirname(import.meta.dirname);
const upstream = path.resolve(root, "../../../MyTuums-Gaming/packages/contract/src");

it("is the reviewed contract, byte for byte", () => {
  expect({
    version: CONTRACT_VERSION,
    sha256: hashContract(path.join(root, "src")),
  }).toEqual(REVIEWED);
  expect(JSON.parse(readFileSync(path.join(root, "contract-hash.json"), "utf8"))).toEqual(REVIEWED);
});

// CI has no MyTuums-Gaming checkout; the pinned hash above still holds there.
it.skipIf(!existsSync(upstream))("matches the MyTuums-Gaming checkout beside this one", () => {
  expect(hashContract(path.join(root, "src"))).toBe(hashContract(upstream));
});
