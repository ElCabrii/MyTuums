import { call, ORPCError } from "@orpc/server";
import { describe, expect, it } from "vitest";
import { NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import {
  anonContext,
  contextFor,
  createTestUser,
  freshSessionFor,
  setUserRole,
} from "./testing/harness.js";
import { appRouter } from "./router.js";
import { containsNul, NUL_QUERY_PROCEDURES, type InputTree } from "./procedures.js";

/** The one input check every base carries: a NUL anywhere in any input. */
const NUL = "hello\u0000world";
const NUL_QUERY = new Set<string>(NUL_QUERY_PROCEDURES);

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
  it("finds a NUL at any depth, and skips bytes and non-plain values", () => {
    expect(containsNul(NUL)).toBe(true);
    expect(containsNul({ a: [1, { b: NUL }] })).toBe(true);
    expect(containsNul({ file: new File([new Uint8Array([0])], "a.png") })).toBe(false);
    expect(containsNul({ q: NUL })).toBe(true);
    expect(containsNul({ outer: { q: NUL } })).toBe(true);
    expect(containsNul({ a: 1, b: null })).toBe(false);
    expect(containsNul({ when: new Date(), map: new Map([["a", NUL]]) })).toBe(false);
    expect(containsNul({ words: "MYTUUMS_NUL_MARKER" })).toBe(false);
  });

  it("names exactly the procedures that keep D1's no-match answer for a NUL query", () => {
    expect(NUL_QUERY_PROCEDURES).toEqual([
      "search.typeahead",
      "search.users",
      "search.posts",
      "post.list",
      "game.list",
      "moderation.searchUsers",
    ]);
  });

  it("refuses a NUL on every base", async () => {
    const member = await createTestUser();
    const moderatorAccount = await createTestUser();
    await setUserRole(moderatorAccount.id, "moderator");
    const moderator = await freshSessionFor(moderatorAccount);
    const cases = [
      [appRouter.moderation.appealOpen, { token: "a".repeat(40), reason: NUL }, anonContext],
      [appRouter.user.follow, { userId: NUL }, contextFor(member)],
      [appRouter.game.bySlug, { slug: NUL }, anonContext],
      [
        appRouter.moderation.removePost,
        { postId: crypto.randomUUID(), reason: NUL },
        contextFor(moderator),
      ],
    ] as const;
    for (const [procedure, input, context] of cases) {
      // SAFETY: each fixture is its procedure's documented input shape.
      await expect(call(procedure as never, input as never, { context })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: NULL_CHARACTER_MESSAGE,
      });
    }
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
      // The named query surfaces keep D1's no-match answer and are covered by
      // the integration NUL suite instead.
      if (NUL_QUERY.has(path)) continue;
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
