import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The publication handler resets feed and thread queries, so those routers
// must exist for their query keys to be built.
const fakeClient = { post: { list: vi.fn(), thread: vi.fn() } };
const pendingVideos = vi.fn<() => Promise<object>>();

installTestOrpc(createTanstackQueryUtils(fakeClient));
installTestRestFetch((url: string) => {
  if (url === "/api/v1/me/pending-videos") return pendingVideos();
  throw new Error(`Unexpected request ${url}`);
});

import { getListPendingVideosQueryKey } from "@/api/generated/api";
import { installTestRestFetch } from "@/api/rest-client";
import { pendingVideosAtom } from "@/atoms/pending-videos";
import { createStore } from "jotai";
import { queryClientAtom } from "jotai-tanstack-query";
import { createTestQueryClient } from "@/test/factories";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { installTestOrpc } from "@/lib/orpc";

const pendingItem = {
  id: "p1",
  videoId: "v1",
  content: "hello",
  parentId: null,
  quotedPostId: null,
  isPrivate: false,
  createdAt: "2026-01-01T00:00:00.000Z",
};

function mountPendingVideos() {
  setTestSession(signedInSession());
  const store = createStore();
  const queryClient = createTestQueryClient();
  queryClient.mount();
  store.set(queryClientAtom, queryClient);
  const unsubscribe = store.sub(pendingVideosAtom, () => {});
  return { queryClient, unsubscribe };
}

const calls = () => pendingVideos.mock.calls.length;

beforeEach(() => {
  vi.useFakeTimers();
  pendingVideos.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("pending videos polling", () => {
  it("does not poll while nothing is pending", async () => {
    pendingVideos.mockResolvedValue({ items: [], nextCursor: null });
    const { unsubscribe } = mountPendingVideos();
    await vi.advanceTimersByTimeAsync(0);
    const settled = calls();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls()).toBe(settled);
    unsubscribe();
  });

  it("polls every five seconds while a video is pending, and stops once it publishes", async () => {
    pendingVideos.mockResolvedValue({ items: [pendingItem], nextCursor: null });
    const { unsubscribe } = mountPendingVideos();
    await vi.advanceTimersByTimeAsync(0);
    const settled = calls();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls()).toBe(settled + 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls()).toBe(settled + 2);

    pendingVideos.mockResolvedValue({ items: [], nextCursor: null });
    await vi.advanceTimersByTimeAsync(5000);
    const emptied = calls();
    expect(emptied).toBe(settled + 3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls()).toBe(emptied);
    unsubscribe();
  });

  it("restarts polling when a submit invalidates the query", async () => {
    pendingVideos.mockResolvedValue({ items: [], nextCursor: null });
    const { queryClient, unsubscribe } = mountPendingVideos();
    await vi.advanceTimersByTimeAsync(0);
    const settled = calls();

    pendingVideos.mockResolvedValue({ items: [pendingItem], nextCursor: null });
    await queryClient.invalidateQueries({ queryKey: getListPendingVideosQueryKey() });
    expect(calls()).toBe(settled + 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls()).toBe(settled + 2);
    unsubscribe();
  });
});
