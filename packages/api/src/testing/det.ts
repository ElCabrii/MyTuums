/**
 * Deterministic ids for comparison fixtures: the same name always maps to
 * the same UUID, so a tie broken by id has the same order in the captured D1
 * run and in the Postgres run that reads the capture. Only code-generated
 * values (a row the API inserts, `now()`) stay random and are normalized at
 * the comparison site.
 */
import { createHash } from "node:crypto";

export function detId(name: string): string {
  const hash = createHash("sha1").update(`mytuums-det:${name}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** One deterministic id per call, in call order — for seeded PRNG suites. */
export function detSeq(prefix: string): () => string {
  let counter = 0;
  return () => detId(`${prefix}-${(counter += 1)}`);
}
