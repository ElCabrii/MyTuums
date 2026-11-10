import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The publication handler resets feed, thread and notification queries, so
// those routers must exist for their query keys to be built.
const fakeClient = {
  video: { pending: vi.fn(), cancel: vi.fn() },
  post: { list: vi.fn(), thread: vi.fn() },
  notification: { list: vi.fn() },
};

installTestOrpc(createTanstackQueryUtils(fakeClient));

import { orpc } from "@/lib/orpc";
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
  createdAt: new Date("2026-01-01T00:00:00Z"),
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

const calls = () => fakeClient.video.pending.mock.calls.length;

beforeEach(() => {
  vi.useFakeTimers();
  fakeClient.video.pending.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("pending videos polling", () => {
  it("does not poll while nothing is pending", async () => {
    fakeClient.video.pending.mockResolvedValue([]);
    const { unsubscribe } = mountPendingVideos();
    await vi.advanceTimersByTimeAsync(0);
    const settled = calls();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls()).toBe(settled);
    unsubscribe();
  });

  it("polls every five seconds while a video is pending, and stops once it publishes", async () => {
    fakeClient.video.pending.mockResolvedValue([pendingItem]);
    const { unsubscribe } = mountPendingVideos();
    await vi.advanceTimersByTimeAsync(0);
    const settled = calls();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls()).toBe(settled + 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls()).toBe(settled + 2);

    fakeClient.video.pending.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(5000);
    const emptied = calls();
    expect(emptied).toBe(settled + 3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls()).toBe(emptied);
    unsubscribe();
  });

  it("restarts polling when a submit invalidates the query", async () => {
    fakeClient.video.pending.mockResolvedValue([]);
    const { queryClient, unsubscribe } = mountPendingVideos();
    await vi.advanceTimersByTimeAsync(0);
    const settled = calls();

    fakeClient.video.pending.mockResolvedValue([pendingItem]);
    await queryClient.invalidateQueries({ queryKey: orpc.video.pending.key() });
    expect(calls()).toBe(settled + 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls()).toBe(settled + 2);
    unsubscribe();
  });
});
