import { describe, expect, it } from "vitest";
import type {
  GetApiV1SearchPosts200,
  GetApiV1SearchTypeahead200,
  GetApiV1SearchUsers200,
} from "@/api/generated/model";
import {
  hydrateSearchPostsPage,
  hydrateSearchTypeahead,
  hydrateSearchUsersPage,
} from "@/api/rest-dates";
import { makePost, makeUserSummary } from "@/test/factories";

/** The JSON round trip every REST response makes: dates arrive as ISO text. */
function wire<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("search date hydration", () => {
  it("revives the typeahead users' createdAt", () => {
    const user = makeUserSummary({ createdAt: new Date("2026-01-02T03:04:05.000Z") });
    const page = wire<GetApiV1SearchTypeahead200>({ users: [user], games: [], posts: [] });

    expect(page.users[0]?.createdAt).toBe("2026-01-02T03:04:05.000Z");
    const hydrated = hydrateSearchTypeahead(page);
    expect(hydrated.users[0]?.createdAt).toBeInstanceOf(Date);
    expect(hydrated.users[0]?.createdAt.toISOString()).toBe("2026-01-02T03:04:05.000Z");
  });

  it("revives user page rows and keeps the cursor", () => {
    const page = wire<GetApiV1SearchUsers200>({
      items: [makeUserSummary()],
      nextCursor: "cursor-1",
    });

    const hydrated = hydrateSearchUsersPage(page);
    expect(hydrated.items[0]?.createdAt).toBeInstanceOf(Date);
    expect(hydrated.nextCursor).toBe("cursor-1");
  });

  it("revives post dates, keeps a missing editedAt null, and keeps gameMentions", () => {
    const page = wire<GetApiV1SearchPosts200>({
      items: [
        makePost({ editedAt: new Date("2026-02-03T04:05:06.000Z") }),
        makePost({ editedAt: null }),
      ],
      nextCursor: null,
      gameMentions: { doom: "doom" },
    });

    const hydrated = hydrateSearchPostsPage(page);
    expect(hydrated.items[0]?.createdAt).toBeInstanceOf(Date);
    expect(hydrated.items[0]?.editedAt).toBeInstanceOf(Date);
    expect(hydrated.items[1]?.editedAt).toBeNull();
    expect(hydrated.gameMentions).toEqual({ doom: "doom" });
  });
});
