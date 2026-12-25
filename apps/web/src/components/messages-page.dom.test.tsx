import { beforeEach, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";

import { installTestRestFetch } from "@/api/rest-client";
import type { ConversationItem } from "@/lib/api-types";
import { messagesUnreadQueryOptions } from "@/lib/query-definitions";
import { MessagesPage } from "@/components/messages-page";
import { renderWithProviders } from "@/test/render";
import { createTestQueryClient } from "@/test/factories";
import { m } from "@/paraglide/messages.js";
import type { QueryClient } from "@tanstack/react-query";

type RestBody = object;
// The inbox and badge are REST (plan 005 area 6); fixtures hold `Date`s and
// the wire carries the ISO text the hydrators revive.
const api = {
  conversations: vi.fn<() => Promise<RestBody>>(),
  unreadCount: vi.fn<() => Promise<RestBody>>(),
};

installTestRestFetch(async (url: string) => {
  const path = url.split("?")[0];
  if (path === "/api/v1/conversations") {
    // SAFETY: a JSON round trip keeps the shape, with dates as their ISO text.
    return JSON.parse(JSON.stringify(await api.conversations())) as RestBody;
  }
  if (path === "/api/v1/messages/unread-count") return api.unreadCount();
  throw new Error(`Unexpected request ${url}`);
});

/**
 * The inbox surface's two badge contracts: each conversation row carries its
 * own unread count (the sender's tally, not a dot), and the browser tab
 * mirrors the header badge — "(5) Messages - MyTuums" while mail is owed,
 * plain "Messages - MyTuums" once it is not.
 */

const OTHER = "user-2";

function conversationRow(overrides: Partial<ConversationItem> = {}): ConversationItem {
  return {
    group: null,
    conversationId: "c-1",
    lastMessageAt: new Date(),
    lastReadAt: null,
    unreadCount: 0,
    lastMessage: {
      conversationId: "c-1",
      senderId: OTHER,
      body: "hi",
      mediaKind: null,
      createdAt: new Date(),
    },
    user: { id: OTHER, name: "Other", username: "other", displayUsername: "Other", image: null },
    ...overrides,
  };
}

function renderPage(queryClient: QueryClient) {
  return renderWithProviders(<MessagesPage />, {
    signedInAs: { id: "viewer-1" },
    initialPath: "/messages",
    queryClient,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

it("each conversation row shows its own unread count, capped past ninety-nine", async () => {
  api.conversations.mockResolvedValue({
    items: [
      conversationRow({ conversationId: "c-1", unreadCount: 3 }),
      conversationRow({
        conversationId: "c-2",
        unreadCount: 0,
        lastMessage: {
          conversationId: "c-1",
          senderId: "viewer-1",
          body: "my own",
          mediaKind: null,
          createdAt: new Date(),
        },
      }),
      conversationRow({ conversationId: "c-3", unreadCount: 120 }),
    ],
    nextCursor: null,
  });
  api.unreadCount.mockResolvedValue({ unreadCount: 123, requestCount: 0 });

  await renderPage(createTestQueryClient());

  expect(await screen.findByText("3")).toBeTruthy();
  expect(screen.getByText("99+")).toBeTruthy();
  // A read row carries no badge at all — no orphan "0" for screen readers.
  expect(screen.queryByText("0")).toBeNull();
  // Rows navigate, so they are links, not buttons.
  expect(
    screen.getAllByRole("link").filter((a) => a.getAttribute("href")?.startsWith("/messages/c-")),
  ).toHaveLength(3);
});

// Wave 13: Arabic and Hebrew rows were laid out left to right. "You:" and the time are ours.
it("lets a name and a preview choose their own direction, apart from “You:” and the time", async () => {
  const row = conversationRow();
  api.conversations.mockResolvedValue({
    items: [
      {
        ...row,
        user: { ...row.user, name: "נועם כהן" },
        lastMessage: { ...row.lastMessage, senderId: "viewer-1", body: "مرحبا @other!" },
      },
    ],
    nextCursor: null,
  });
  api.unreadCount.mockResolvedValue({ unreadCount: 0, requestCount: 0 });

  await renderPage(createTestQueryClient());

  expect(await screen.findByText("נועם כהן")).toHaveAttribute("dir", "auto");
  expect(screen.getByText("مرحبا @other!")).toHaveAttribute("dir", "auto");
  for (const ours of [`${m.messages_you()}:`, m.post_just_now()]) {
    expect(screen.getByText(ours).closest('[dir="auto"]')).toBeNull();
  }
});

it("the tab title mirrors the unread total and drops the prefix when it clears", async () => {
  api.conversations.mockResolvedValue({
    items: [conversationRow({ unreadCount: 5 })],
    nextCursor: null,
  });
  api.unreadCount.mockResolvedValue({ unreadCount: 5, requestCount: 0 });

  const { queryClient } = await renderPage(createTestQueryClient());
  await waitFor(() => expect(document.title).toBe("(5) Messages - MyTuums"));

  // The badge clears through the same cache the SSE push invalidates; the
  // tab must follow without a remount.
  queryClient.setQueryData(messagesUnreadQueryOptions().queryKey, {
    unreadCount: 0,
    requestCount: 0,
  });
  await waitFor(() => expect(document.title).toBe("Messages - MyTuums"));
});
