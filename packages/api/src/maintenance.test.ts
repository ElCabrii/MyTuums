import type { AnyProcedure } from "@orpc/server";
import { describe, expect, it } from "vitest";
import {
  isReadProcedure,
  isWriteProcedure,
  isWritesBlocked,
  MAINTENANCE_MODE,
  READ_PROCEDURES,
  WRITE_PROCEDURES,
} from "./maintenance.js";
import { appRouter as d1Router } from "./router.js";
import { appRouter as pgRouter } from "./pg/router.js";

/**
 * Maintenance mode must know which RPCs write. The router is the source of
 * truth, so this sweep fails the day a procedure is added without being put
 * in one of the two lists next to it.
 */
type RouterNode = AnyProcedure | { readonly [key: string]: RouterNode };
type RouterTree = { readonly [key: string]: RouterNode };

function leaves(node: RouterTree, prefix = ""): string[] {
  const paths: string[] = [];
  for (const [segment, value] of Object.entries(node)) {
    if (segment.startsWith("~")) continue;
    const path = prefix === "" ? segment : `${prefix}.${segment}`;
    // oRPC marks every procedure with an own `~orpc` key; a namespace does not.
    if ("~orpc" in value) {
      paths.push(path);
      continue;
    }
    paths.push(...leaves(value, path));
  }
  return paths;
}

describe("maintenance procedure classification", () => {
  it("classifies every procedure on both routers, with no overlap", () => {
    const classified = [...READ_PROCEDURES, ...WRITE_PROCEDURES].sort();
    expect(new Set(classified).size).toBe(classified.length);
    for (const router of [d1Router, pgRouter]) {
      expect(leaves(router).sort()).toEqual(classified);
    }
  });

  it("treats an unclassified path as a write", () => {
    expect(isWriteProcedure("post.create")).toBe(true);
    expect(isReadProcedure("post.create")).toBe(false);
    expect(isWriteProcedure("post.list")).toBe(false);
    expect(isReadProcedure("post.list")).toBe(true);
    expect(isWriteProcedure("future.write")).toBe(true);
    expect(isReadProcedure("future.read")).toBe(false);
  });

  it("reads only the one on value", () => {
    expect(MAINTENANCE_MODE).toBe("MAINTENANCE_MODE");
    expect(isWritesBlocked("writes-blocked")).toBe(true);
    expect(isWritesBlocked("off")).toBe(false);
    expect(isWritesBlocked(undefined)).toBe(false);
  });
});
