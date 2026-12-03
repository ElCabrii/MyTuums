import { call, ORPCError } from "@orpc/server";
import { describe, expect, it } from "vitest";
import { NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import { anonContext } from "./testing/harness.js";
import { appRouter } from "./router.js";
import { containsNul, type InputTree } from "./procedures.js";

/** The one input check every base carries: a NUL anywhere in any input. */
const NUL = "hello\u0000world";

interface ProcedureObject {
  readonly "~orpc": object;
}
type RouterTree = ProcedureObject | { readonly [key: string]: RouterTree };

function isProcedure(value: RouterTree): value is ProcedureObject {
  return "~orpc" in value;
}

function proceduresIn(
  router: RouterTree,
  path: string[] = [],
  found: Array<{ path: string; procedure: ProcedureObject }> = [],
) {
  // SAFETY: the router-object branch is the only one recursed into; a
  // procedure object is recognised by `isProcedure` before its children read.
  for (const [key, value] of Object.entries(router as Record<string, RouterTree>)) {
    if (isProcedure(value)) found.push({ path: [...path, key].join("."), procedure: value });
    else proceduresIn(value, [...path, key], found);
  }
  return found;
}

const nulMessage = (error: Error) =>
  error instanceof ORPCError && error.message === NULL_CHARACTER_MESSAGE;

describe("the central NUL input check", () => {
  it("finds a NUL at any depth, and skips File bytes and search queries", () => {
    expect(containsNul(NUL)).toBe(true);
    expect(containsNul({ a: [1, { b: NUL }] })).toBe(true);
    expect(containsNul({ file: new File([new Uint8Array([0])], "a.png") })).toBe(false);
    expect(containsNul({ q: NUL })).toBe(false);
    expect(containsNul({ outer: { q: NUL } })).toBe(false);
    expect(containsNul({ a: 1, b: null })).toBe(false);
  });

  it.each([
    ["base", appRouter.moderation.appealOpen, { token: "a".repeat(40), reason: NUL }],
    ["protected", appRouter.user.follow, { userId: NUL }],
    ["public read", appRouter.game.bySlug, { slug: NUL }],
    ["moderator", appRouter.moderation.removePost, { postId: crypto.randomUUID(), reason: NUL }],
  ] as const)("refuses a NUL on the %s base", async (_base, procedure, input) => {
    // SAFETY: the call signature is generic over each procedure's own input;
    // every fixture above is that procedure's documented shape.
    await expect(
      call(procedure as never, input as never, { context: anonContext }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: NULL_CHARACTER_MESSAGE,
    });
  });

  it("walks every procedure in the router and never accepts a NUL input", async () => {
    const procedures = proceduresIn(appRouter);
    expect(procedures.length).toBeGreaterThan(40);
    // Any property a schema reads is a NUL string: string fields validate and
    // reach the guard, while required non-string fields are a validation
    // refusal instead — never an accepted call.
    // SAFETY: an empty object stands in for any object input; every property
    // read below yields the NUL sentinel.
    const probe: InputTree = new Proxy<Record<string, InputTree>>(
      {},
      {
        get: (_target, property) => (property === "then" ? undefined : NUL),
        ownKeys: () => [],
      },
    );
    let guarded = 0;
    for (const { path, procedure } of procedures) {
      // SAFETY: `procedure` has oRPC's runtime shape; `call` is generic over it.
      const outcome = await call(procedure as never, probe, { context: anonContext }).then(
        () => "accepted",
        (error: Error) => (nulMessage(error) ? "guarded" : "refused"),
      );
      expect(outcome, path).not.toBe("accepted");
      if (outcome === "guarded") guarded += 1;
    }
    expect(guarded).toBeGreaterThan(0);
  });
});
