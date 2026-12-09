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

describe("search date hydration", () => {
  it("revives the typeahead users' createdAt", () => {
    const user = makeUserSummary({ createdAt: new Date("2026-01-02T03:04:05.000Z") });
    // SAFETY: the JSON round trip every REST response makes writes `createdAt`
    // as ISO text, which is exactly what the wire type declares.
    const page = JSON.parse(
      JSON.stringify({ users: [user], games: [], posts: [] }),
    ) as GetApiV1SearchTypeahead200;

    expect(page.users[0]?.createdAt).toBe("2026-01-02T03:04:05.000Z");
    const hydrated = hydrateSearchTypeahead(page);
    expect(hydrated.users[0]?.createdAt).toBeInstanceOf(Date);
    expect(hydrated.users[0]?.createdAt.toISOString()).toBe("2026-01-02T03:04:05.000Z");
  });

  it("revives user page rows and keeps the cursor", () => {
    // SAFETY: the JSON round trip writes `createdAt` as ISO text, matching the
    // wire type.
    const page = JSON.parse(
      JSON.stringify({ items: [makeUserSummary()], nextCursor: "cursor-1" }),
    ) as GetApiV1SearchUsers200;

    const hydrated = hydrateSearchUsersPage(page);
    expect(hydrated.items[0]?.createdAt).toBeInstanceOf(Date);
    expect(hydrated.nextCursor).toBe("cursor-1");
  });

  it("revives post dates, keeps a missing editedAt null, and keeps gameMentions", () => {
    // SAFETY: the JSON round trip writes post dates as ISO text, matching the
    // wire type.
    const page = JSON.parse(
      JSON.stringify({
        items: [
          makePost({ editedAt: new Date("2026-02-03T04:05:06.000Z") }),
          makePost({ editedAt: null }),
        ],
        nextCursor: null,
        gameMentions: { doom: "doom" },
      }),
    ) as GetApiV1SearchPosts200;

    const hydrated = hydrateSearchPostsPage(page);
    expect(hydrated.items[0]?.createdAt).toBeInstanceOf(Date);
    expect(hydrated.items[0]?.editedAt).toBeInstanceOf(Date);
    expect(hydrated.items[1]?.editedAt).toBeNull();
    expect(hydrated.gameMentions).toEqual({ doom: "doom" });
  });
});
