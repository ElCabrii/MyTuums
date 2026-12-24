import { describe, expect, it } from "vitest";
import { replaceEqualDeep } from "@tanstack/react-query";
import type {
  GetApiV1Me200,
  GetApiV1MeFollowRequests200,
  GetApiV1Notifications200,
  GetApiV1SearchPosts200,
  GetApiV1SearchTypeahead200,
  GetApiV1SearchUsers200,
  GetApiV1UsersUsername200,
  GetApiV1UsersUsernameFollowers200,
  GetPostThread200,
  PostReplyPage,
} from "@/api/generated/model";
import {
  hydrateFollowListPage,
  hydrateFollowRequestPage,
  hydrateMe,
  hydrateNotificationListPage,
  hydratePostPage,
  hydrateProfile,
  hydrateSearchPostsPage,
  hydrateSearchTypeahead,
  hydrateSearchUsersPage,
  hydrateThread,
} from "@/api/rest-dates";
import {
  makeNotification,
  makePost,
  makePostListPage,
  makeProfile,
  makeThread,
  makeUserSummary,
} from "@/test/factories";

describe("account and profile date hydration", () => {
  it("revives every nullable date on the caller's account", () => {
    // SAFETY: the JSON round trip writes the dates as ISO text, which is
    // exactly what the wire type declares.
    const me = JSON.parse(
      JSON.stringify({
        id: "u1",
        name: "Alex",
        email: "alex@example.com",
        emailVerified: true,
        image: null,
        createdAt: new Date("2026-01-02T03:04:05.000Z"),
        updatedAt: new Date("2026-01-03T03:04:05.000Z"),
        username: "alex",
        displayUsername: "Alex",
        role: "user",
        banned: false,
        banReason: null,
        banExpires: null,
        twoFactorEnabled: false,
        lastLoginMethod: "email",
        dateOfBirth: new Date("1995-01-01T00:00:00.000Z"),
        bio: null,
        bannerImage: null,
        imageOriginal: null,
        bannerImageOriginal: null,
        themePreference: "dark",
        localePreference: "en",
        legalAcceptedAt: null,
        legalVersion: null,
        isPrivate: false,
      }),
    ) as GetApiV1Me200;

    expect(me.createdAt).toBe("2026-01-02T03:04:05.000Z");
    const hydrated = hydrateMe(me);
    expect(hydrated.createdAt).toBeInstanceOf(Date);
    expect(hydrated.updatedAt).toBeInstanceOf(Date);
    expect(hydrated.dateOfBirth?.toISOString()).toBe("1995-01-01T00:00:00.000Z");
    expect(hydrated.banExpires).toBeNull();
    expect(hydrated.legalAcceptedAt).toBeNull();
  });

  it("revives a profile's createdAt", () => {
    // SAFETY: the JSON round trip writes `createdAt` as ISO text.
    const profile = JSON.parse(JSON.stringify(makeProfile())) as GetApiV1UsersUsername200;
    expect(hydrateProfile(profile).createdAt).toBeInstanceOf(Date);
  });

  it("revives both dates on follower/following rows and the request inbox", () => {
    // SAFETY: the JSON round trip writes the dates as ISO text.
    const page = JSON.parse(
      JSON.stringify({ items: [makeUserSummary()], nextCursor: null }),
    ) as GetApiV1UsersUsernameFollowers200;
    const hydrated = hydrateFollowListPage(page);
    expect(hydrated.items[0]?.createdAt).toBeInstanceOf(Date);
    expect(hydrated.items[0]?.followedAt).toBeInstanceOf(Date);

    // SAFETY: same JSON round trip; the request row swaps followedAt for
    // requestedAt.
    const requests = JSON.parse(
      JSON.stringify({
        items: [{ ...makeUserSummary(), requestedAt: new Date("2026-02-03T00:00:00.000Z") }],
        nextCursor: null,
      }),
    ) as GetApiV1MeFollowRequests200;
    const hydratedRequests = hydrateFollowRequestPage(requests);
    expect(hydratedRequests.items[0]?.createdAt).toBeInstanceOf(Date);
    expect(hydratedRequests.items[0]?.requestedAt).toBeInstanceOf(Date);
  });
});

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

describe("notification date hydration", () => {
  it("revives notification dates and keeps a missing targetPostDeletedAt null", () => {
    // SAFETY: the JSON round trip every REST response makes writes the dates
    // as ISO text, which is exactly what the wire type declares.
    const page = JSON.parse(
      JSON.stringify({
        items: [
          makeNotification({
            createdAt: new Date("2026-03-04T05:06:07.000Z"),
            targetPostDeletedAt: new Date("2026-03-05T00:00:00.000Z"),
          }),
          makeNotification({ targetPostDeletedAt: null }),
        ],
        nextCursor: "cursor-1",
      }),
    ) as GetApiV1Notifications200;

    expect(page.items[0]?.createdAt).toBe("2026-03-04T05:06:07.000Z");
    const hydrated = hydrateNotificationListPage(page);
    expect(hydrated.items[0]?.createdAt).toBeInstanceOf(Date);
    expect(hydrated.items[0]?.createdAt.toISOString()).toBe("2026-03-04T05:06:07.000Z");
    expect(hydrated.items[0]?.targetPostDeletedAt).toBeInstanceOf(Date);
    expect(hydrated.items[1]?.targetPostDeletedAt).toBeNull();
    expect(hydrated.nextCursor).toBe("cursor-1");
  });
});

describe("post page and thread date hydration", () => {
  const reposted = makePost({
    id: "reposted",
    editedAt: new Date("2026-04-05T00:00:00.000Z"),
    repostedBy: {
      id: "reposter",
      name: "R",
      username: "r",
      displayUsername: "r",
      image: null,
      repostedAt: new Date("2026-04-06T00:00:00.000Z"),
    },
  });

  it("revives every post date, including a repost event and an inline reply branch", () => {
    // SAFETY: the JSON round trip every REST response makes writes the dates
    // as ISO text, which is exactly what the wire type declares.
    const page = JSON.parse(
      JSON.stringify(
        makePostListPage({
          items: [
            reposted,
            makePost({ id: "plain", createdAt: new Date("2026-04-04T00:00:00.000Z") }),
          ],
          nextCursor: "next",
          continuations: [
            { rootPostId: "plain", items: [makePost({ id: "branch" })], nextCursor: null },
          ],
        }),
      ),
    ) as PostReplyPage;

    const hydrated = hydratePostPage(page);

    expect(hydrated.items[0]?.editedAt).toEqual(new Date("2026-04-05T00:00:00.000Z"));
    expect(hydrated.items[0]?.repostedBy?.repostedAt).toEqual(new Date("2026-04-06T00:00:00.000Z"));
    expect(hydrated.items[1]?.createdAt).toEqual(new Date("2026-04-04T00:00:00.000Z"));
    expect(hydrated.items[1]?.editedAt).toBeNull();
    expect(hydrated.items[1]?.repostedBy).toBeNull();
    expect(hydrated.nextCursor).toBe("next");
    const branch = hydrated.continuations?.[0]?.items[0];
    expect(branch?.createdAt).toBeInstanceOf(Date);
  });

  // Otherwise every refetch re-renders every card in the feed.
  it("gives React Query nothing new when a refetch repeats the page", () => {
    // SAFETY: the same JSON round trip as above.
    const wire = () =>
      JSON.parse(JSON.stringify(makePostListPage({ items: [reposted] }))) as PostReplyPage;
    const cached = hydratePostPage(wire());

    expect(replaceEqualDeep(cached, hydratePostPage(wire()))).toBe(cached);
  });

  it("adds no continuations key to a page the server sent without one", () => {
    // SAFETY: as above — the wire shape of a chronological page.
    const { items, nextCursor, gameMentions, ranking } = JSON.parse(
      JSON.stringify(makePostListPage({ items: [makePost()] })),
    ) as PostReplyPage;
    const wire: PostReplyPage = { items, nextCursor, gameMentions, ranking };

    expect("continuations" in hydratePostPage(wire)).toBe(false);
  });

  it("revives the focused post and every ancestor of a thread", () => {
    // SAFETY: the same JSON round trip for the thread payload.
    const thread = JSON.parse(
      JSON.stringify(
        makeThread({
          post: makePost({ createdAt: new Date("2026-05-01T00:00:00.000Z") }),
          ancestors: [makePost({ createdAt: new Date("2026-04-30T00:00:00.000Z") })],
        }),
      ),
    ) as GetPostThread200;

    const hydrated = hydrateThread(thread);

    expect(hydrated.post.createdAt).toEqual(new Date("2026-05-01T00:00:00.000Z"));
    expect(hydrated.ancestors[0]?.createdAt).toEqual(new Date("2026-04-30T00:00:00.000Z"));
  });
});
