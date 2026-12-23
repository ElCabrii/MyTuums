import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import type { QueryKey } from "@tanstack/react-query";
import { renderWithProviders } from "@/test/render";
import { useMessageEvents } from "@/hooks/use-message-events";
import { setMonitoringAdapterForTesting } from "@/lib/monitoring";
import { messageDraftFor, setMessageDraft } from "@/atoms/messages";
import {
  conversationsQueryKeyPrefix,
  conversationsQueryOptions,
  messageRequestsQueryOptions,
  messageThreadQueryOptions,
  messagesUnreadQueryOptions,
} from "@/lib/query-definitions";

/**
 * The message-event subscription contract (issue #408): one EventSource for
 * the app while the protected product is ready, refreshed lists on EVERY
 * (re)connection, and nothing but close on unmount. A fake EventSource
 * stands in — jsdom has none, and the assertions are about the client's
 * reaction to the stream's lifecycle, not the wire.
 */

const constructors: FakeEventSourceInstance[] = [];

/** jsdom has no EventSource; this fake records constructions and replays the
 * stream lifecycle the assertions drive. */
class FakeEventSourceInstance {
  static readonly CLOSED = 2;
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, ((event: MessageEvent<string>) => void)[]>();
  readonly closed = vi.fn();

  constructor(readonly url: string) {
    constructors.push(this);
  }

  addEventListener(kind: string, listener: (event: MessageEvent<string>) => void): void {
    this.listeners.set(kind, [...(this.listeners.get(kind) ?? []), listener]);
  }

  emit(kind: string, data = "{}"): void {
    if (kind === "open") {
      this.readyState = 1;
      this.onopen?.();
      return;
    }
    for (const listener of this.listeners.get(kind) ?? [])
      listener(new MessageEvent(kind, { data }));
  }

  /** Simulates a stream error: `closed` mirrors the browser giving up
   * (HTTP error status) versus retrying a network drop on its own. */
  fail(closed: boolean): void {
    this.readyState = closed ? FakeEventSourceInstance.CLOSED : 0;
    this.onerror?.();
  }

  close(): void {
    this.closed();
  }
}

function SubscriptionProbe() {
  useMessageEvents();
  return null;
}

beforeEach(() => {
  constructors.length = 0;
  vi.stubGlobal("EventSource", FakeEventSourceInstance);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderProbe() {
  return renderWithProviders(<SubscriptionProbe />, { signedInAs: true });
}

describe("useMessageEvents", () => {
  it("opens one stream, refreshes everything on connection, scopes each event to its conversation, and closes on unmount", async () => {
    const { queryClient, unmount } = await renderProbe();

    await act(async () => {
      await vi.waitFor(() => expect(constructors).toHaveLength(1));
    });
    expect(constructors[0].url).toBe("/events/messages");

    const threadA = "00000000-0000-4000-8000-00000000000a";
    const threadB = "00000000-0000-4000-8000-00000000000b";
    const keys = {
      conversations: conversationsQueryOptions().queryKey,
      requests: messageRequestsQueryOptions().queryKey,
      unread: messagesUnreadQueryOptions().queryKey,
      threadA: messageThreadQueryOptions(threadA).queryKey,
      threadB: messageThreadQueryOptions(threadB).queryKey,
    };
    const seed = () => {
      for (const key of Object.values<QueryKey>(keys))
        queryClient.setQueryData(key, { seeded: true });
    };
    const invalidated = () =>
      Object.entries(keys)
        .filter(([, key]) => queryClient.getQueryState(key)?.isInvalidated)
        .map(([name]) => name)
        .sort();
    const emit = (kind: string, data?: string) => {
      seed();
      act(() => constructors[0].emit(kind, data));
      return invalidated();
    };

    // The connection is the recovery path: everything is refreshed.
    expect(emit("open")).toEqual(["conversations", "requests", "threadA", "threadB", "unread"]);
    expect(emit("message", JSON.stringify({ conversationId: threadA }))).toEqual([
      "conversations",
      "requests",
      "threadA",
      "unread",
    ]);
    expect(emit("read", JSON.stringify({ conversationId: threadA }))).toEqual([
      "conversations",
      "unread",
    ]);
    expect(emit("conversation", JSON.stringify({ conversationId: threadA }))).toEqual([
      "conversations",
      "requests",
      "threadA",
      "unread",
    ]);
    expect(emit("message", "not json")).toEqual([
      "conversations",
      "requests",
      "threadA",
      "threadB",
      "unread",
    ]);

    unmount();
    expect(constructors[0].closed).toHaveBeenCalled();
  });

  it("recreates the stream with backoff after the browser closes it on an HTTP error", async () => {
    const { queryClient, unmount } = await renderProbe();
    await act(async () => {
      await vi.waitFor(() => expect(constructors).toHaveLength(1));
    });
    vi.useFakeTimers();
    // The longest wait; the shortest is checked at the end.
    const random = vi.spyOn(Math, "random").mockReturnValue(1);

    act(() => constructors[0].fail(true));
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(constructors).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(constructors).toHaveLength(2);
    expect(constructors[1].url).toBe("/events/messages");

    // A successful open refreshes everything again.
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    act(() => constructors[1].emit("open"));
    expect(invalidateSpy.mock.calls.map(([options]) => options?.queryKey)).toContainEqual(
      conversationsQueryKeyPrefix,
    );

    // The open reset the backoff; two failures without an open double it.
    act(() => constructors[1].fail(true));
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(constructors).toHaveLength(3);
    act(() => constructors[2].fail(true));
    await act(() => vi.advanceTimersByTimeAsync(9_999));
    expect(constructors).toHaveLength(3);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(constructors).toHaveLength(4);
    act(() => constructors[3].fail(true));
    await act(() => vi.advanceTimersByTimeAsync(19_999));
    expect(constructors).toHaveLength(4);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(constructors).toHaveLength(5);

    // Clients refused together spread out: each waits between half and all of its delay.
    random.mockReturnValue(0);
    act(() => constructors[4].emit("open"));
    act(() => constructors[4].fail(true));
    await act(() => vi.advanceTimersByTimeAsync(2_499));
    expect(constructors).toHaveLength(5);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(constructors).toHaveLength(6);

    act(() => constructors[5].fail(true));
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(constructors).toHaveLength(6);
  });

  it("reports a stream refused five times in a row, once", async () => {
    const report = vi.fn();
    setMonitoringAdapterForTesting(report);
    const { unmount } = await renderProbe();
    await act(async () => {
      await vi.waitFor(() => expect(constructors).toHaveLength(1));
    });
    vi.useFakeTimers();
    for (let failures = 1; failures <= 7; failures++) {
      act(() => constructors.at(-1)?.fail(true));
      expect(report).toHaveBeenCalledTimes(failures < 5 ? 0 : 1);
      await act(() => vi.advanceTimersByTimeAsync(300_000));
    }
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ area: "messages", action: "sse_closed" }),
    );
    unmount();
    setMonitoringAdapterForTesting(null);
  });

  it("leaves a stream the browser is already retrying alone", async () => {
    await renderProbe();
    await act(async () => {
      await vi.waitFor(() => expect(constructors).toHaveLength(1));
    });
    vi.useFakeTimers();

    act(() => constructors[0].fail(false));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(constructors).toHaveLength(1);
  });

  it("revocation erases the affected group cache and draft without clearing another conversation", async () => {
    const { queryClient } = await renderProbe();
    const conversationId = "00000000-0000-4000-8000-000000000001";
    const key: QueryKey = messageThreadQueryOptions(conversationId).queryKey;
    const otherKey: QueryKey = messageThreadQueryOptions("other").queryKey;
    queryClient.setQueryData(key, { privateText: "Removed group" });
    queryClient.setQueryData(otherKey, { privateText: "Other group" });
    setMessageDraft(`group:${conversationId}`, "Unsent private draft");
    act(() => constructors[0].emit("revoked", JSON.stringify({ conversationId })));
    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(queryClient.getQueryData(otherKey)).toEqual({ privateText: "Other group" });
    expect(messageDraftFor(`group:${conversationId}`)).toBe("");
  });

  it("opens nothing while the protected product is not ready", async () => {
    const { unmount } = await renderWithProviders(<SubscriptionProbe />, {
      signedInAs: { legalAcceptedAt: null },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(constructors).toHaveLength(0);
    unmount();
  });
});
