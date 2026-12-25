import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import { videoDraftAtomFamily } from "@/atoms/video-upload";
import { useState, type ReactElement } from "react";

import { MESSAGE_BODY_MAX_LENGTH } from "@my-tuums/api/constants";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import type { MessageItem } from "@/lib/api-types";
import { messageThreadQueryOptions } from "@/lib/query-definitions";
import { clearMessageDrafts } from "@/atoms/messages";
import { reportDialogAtom } from "@/atoms/dialog-targets";
import { GlobalDialogs } from "@/components/global-dialogs";
import { MessageThreadPane, NewMessagePane } from "@/components/message-thread";
import { renderWithProviders } from "@/test/render";
import { createTestQueryClient } from "@/test/factories";
import { m } from "@/paraglide/messages.js";
import { createPostAttachment, installTestPostAttachment } from "@/lib/media";
import type { QueryClient } from "@tanstack/react-query";

type RestBody = object;
// The pane's reads and writes are REST (plan 005 area 6): the transport seam
// answers the generated operations by method and path.
const api = {
  thread: vi.fn<(conversationId: string, cursor: string | null) => Promise<RestBody>>(),
  markRead:
    vi.fn<(conversationId: string, body: { lastSeenMessageId: string }) => Promise<RestBody>>(),
  conversationWith: vi.fn<() => Promise<RestBody>>(),
  unreadCount: vi.fn<() => Promise<RestBody>>(),
  send: vi.fn<() => Promise<RestBody>>(),
  hide: vi.fn<(conversationId: string) => Promise<RestBody>>(),
  remove: vi.fn<(messageId: string) => Promise<RestBody>>(),
};

/** Fixtures hold `Date`s; the wire carries the ISO text the hydrators revive. */
const wire = <Body extends RestBody>(body: Body): Body =>
  // SAFETY: a JSON round trip keeps the shape, with dates as their ISO text.
  JSON.parse(JSON.stringify(body)) as Body;

installTestRestFetch(async (url: string, options: RequestInit = {}) => {
  const method = options.method ?? "GET";
  const path = url.split("?")[0];
  const thread = /^\/api\/v1\/conversations\/([^/]+)\/messages$/.exec(path);
  if (method === "GET" && thread) {
    const cursor = new URL(url, "http://test.local").searchParams.get("cursor");
    return wire(await api.thread(thread[1], cursor));
  }
  const read = /^\/api\/v1\/conversations\/([^/]+)\/read-cursor$/.exec(path);
  if (method === "PUT" && read) {
    // SAFETY: `markConversationRead` always sends its JSON body as text.
    const body = JSON.parse(options.body as string) as { lastSeenMessageId: string };
    return wire(await api.markRead(read[1], body));
  }
  const hidden = /^\/api\/v1\/conversations\/([^/]+)$/.exec(path);
  if (method === "DELETE" && hidden) return api.hide(hidden[1]);
  if (method === "GET" && path.endsWith("/conversation")) return api.conversationWith();
  if (method === "GET" && path === "/api/v1/messages/unread-count") return api.unreadCount();
  if (method === "POST" && path === "/api/v1/messages") return wire(await api.send());
  const removed = /^\/api\/v1\/messages\/([^/]+)$/.exec(path);
  if (method === "DELETE" && removed) return wire(await api.remove(removed[1]));
  throw new Error(`Unexpected request ${method} ${url}`);
});

/** The seeded-thread cache shape read back in the first-contact test. */
type ThreadSeed = {
  pages: Array<{ items: Array<{ id: string }> }>;
};

/**
 * The thread pane's two navigation-adjacent contracts (PR #409 review):
 * opening a thread acknowledges through the newest DISPLAYED message even
 * when it is the viewer's own (a reply above an unread incoming message must
 * still clear it), and switching conversations never carries a draft across
 * — the route keys the pane by conversation id, which the switcher probe
 * below mirrors.
 */

const VIEWER = "viewer-1";
const OTHER = "user-2";

function pageMessage(overrides: Partial<MessageItem> = {}): MessageItem {
  return {
    id: crypto.randomUUID(),
    senderId: OTHER,
    senderName: "Sender",
    senderDeleted: false,
    body: "text",
    createdAt: new Date(),
    deletedAt: null,
    attachments: [],
    ...overrides,
  };
}

function seedThread(
  queryClient: QueryClient,
  conversationId: string,
  items: MessageItem[],
  lastReadAt: Date | null,
  hidden = false,
  otherUserId = OTHER,
  nextCursor: string | null = null,
) {
  queryClient.setQueryData(messageThreadQueryOptions(conversationId).queryKey, {
    pages: [
      {
        conversationId,
        lastReadAt,
        hidden,
        group: null,
        user: {
          id: otherUserId,
          name: "Other Person",
          username: "other",
          displayUsername: "Other",
          image: null,
        },
        items,
        nextCursor,
      },
    ],
    pageParams: [undefined],
  });
}

/** Renders the pane the way the route does — keyed by conversation id. */
function ConversationSwitcher() {
  const [conversationId, setConversationId] = useState("a");
  return (
    <div>
      <button type="button" onClick={() => setConversationId("b")}>
        switch to b
      </button>
      <MessageThreadPane key={conversationId} conversationId={conversationId} />
    </div>
  );
}

function makePane(element: ReactElement) {
  const queryClient = createTestQueryClient();
  const render = () => renderWithProviders(element, { signedInAs: { id: VIEWER }, queryClient });
  return { queryClient, render };
}

beforeEach(() => {
  api.markRead.mockReset();
  api.markRead.mockResolvedValue({ lastReadAt: new Date().toISOString(), advanced: true });
  api.thread.mockReset();
  // Drafts are module state keyed by recipient — start every test clean.
  clearMessageDrafts();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("acknowledges through the newest displayed message even when it is the viewer's own reply", async () => {
  // The regression: an outgoing newest message skipped the acknowledgment,
  // leaving the earlier incoming message unread forever — sending never
  // advances the stored cursor.
  const incoming = pageMessage({ id: "incoming-unread", createdAt: new Date(100) });
  const ownReply = pageMessage({ id: "own-newest", senderId: VIEWER, createdAt: new Date(200) });
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-1" />);
  // Newest first, cursor never set: both rows are unread in principle.
  seedThread(queryClient, "c-1", [ownReply, incoming], null);
  api.thread.mockResolvedValue({
    conversationId: "c-1",
    lastReadAt: null,
    user: { id: OTHER, name: "Other", username: "other", displayUsername: "Other", image: null },
    items: [ownReply, incoming],
    nextCursor: null,
  });

  await render();

  await waitFor(() => {
    expect(api.markRead).toHaveBeenCalledWith("c-1", { lastSeenMessageId: "own-newest" });
  });
});

it("a hidden thread renders its history with the hidden notice above it", async () => {
  // Re-opening a hidden conversation (the profile's Message action) shows
  // the shared history, with a banner saying what state the thread is in —
  // not a history-less "new conversation" composer.
  const older = pageMessage({
    id: "history-row",
    body: "shared history",
    createdAt: new Date(100),
  });
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-1" />);
  seedThread(queryClient, "c-1", [older], null, true);
  api.thread.mockResolvedValue({
    conversationId: "c-1",
    lastReadAt: null,
    hidden: true,
    user: { id: OTHER, name: "Other", username: "other", displayUsername: "Other", image: null },
    items: [older],
    nextCursor: null,
  });

  const screen = await render();

  await waitFor(() => expect(screen.getByText("shared history")).toBeVisible());
  expect(
    screen.getByText(
      "You hid this conversation — it is not in your messages. Sending a message brings it back.",
    ),
  ).toBeVisible();
});

it("names a deactivated group sender 'Deleted account', never by name", async () => {
  const gone = pageMessage({
    id: "from-gone",
    body: "my last words",
    senderId: "",
    senderName: "",
    senderDeleted: true,
  });
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="g-1" />);
  const group = { name: "Friends", members: [] };
  const response = {
    conversationId: "g-1",
    lastReadAt: null,
    hidden: false,
    user: null,
    group,
    items: [gone],
    nextCursor: null,
  };
  queryClient.setQueryData(messageThreadQueryOptions("g-1").queryKey, {
    pages: [response],
    pageParams: [undefined],
  });
  api.thread.mockResolvedValue(response);

  const screen = await render();

  await waitFor(() => expect(screen.getByText("my last words")).toBeVisible());
  expect(screen.getByText(m.messages_sender_deleted())).toBeVisible();
  expect(screen.queryByText(m.user_unknown())).not.toBeInTheDocument();
});

it("lets a sender's name, their message and the reply choose their own direction, but not the time", async () => {
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="g-1" />);
  const response = {
    conversationId: "g-1",
    lastReadAt: null,
    hidden: false,
    user: null,
    group: { name: "Friends", members: [] },
    items: [pageMessage({ senderName: "ليلى الفارسي", body: "مرحبا @alice" })],
    nextCursor: null,
  };
  queryClient.setQueryData(messageThreadQueryOptions("g-1").queryKey, {
    pages: [response],
    pageParams: [undefined],
  });
  api.thread.mockResolvedValue(response);

  const screen = await render();

  expect(await screen.findByText("ليلى الفارسي")).toHaveAttribute("dir", "auto");
  expect(screen.getByText(/^مرحبا/)).toHaveAttribute("dir", "auto");
  expect(screen.getByRole("textbox")).toHaveAttribute("dir", "auto");
  expect(screen.getByText(m.post_just_now()).closest('[dir="auto"]')).toBeNull();
});

it("the thread header menu offers hide and reports the other user", async () => {
  const user = userEvent.setup();
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-1" />);
  const now = new Date();
  seedThread(queryClient, "c-1", [], now);
  api.thread.mockResolvedValue({
    conversationId: "c-1",
    lastReadAt: now,
    hidden: false,
    user: { id: OTHER, name: "Other", username: "other", displayUsername: "Other", image: null },
    items: [],
    nextCursor: null,
  });

  const screen = await render();
  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "Write a message" })).toBeVisible(),
  );

  // A lone synchronous click intermittently missed opening the Base UI menu in CI.
  // Exercise the pointer/focus sequence a user generates before checking its actions.
  await user.click(screen.getByRole("button", { name: "More" }));
  const report = await screen.findByRole("menuitem", { name: "Report user" });
  expect(report).toBeVisible();
  expect(screen.getByRole("menuitem", { name: "Hide conversation" })).toBeVisible();

  await user.click(report);
  expect(screen.store.get(reportDialogAtom)).toEqual({ targetType: "user", targetId: OTHER });
});

it("Hide conversation hides it", async () => {
  const user = userEvent.setup();
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-1" />);
  seedThread(queryClient, "c-1", [], new Date());
  api.thread.mockReturnValue(new Promise(() => {}));
  api.hide.mockResolvedValue({ hidden: true });

  const screen = await render();
  await user.click(await screen.findByRole("button", { name: "More" }));
  await user.click(await screen.findByRole("menuitem", { name: "Hide conversation" }));

  await waitFor(() => expect(api.hide).toHaveBeenCalledWith("c-1"));
});

it("keeps the conversation and the half-written message when a refresh fails", async () => {
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-1" />);
  seedThread(queryClient, "c-1", [pageMessage({ body: "still readable" })], new Date());
  api.thread.mockRejectedValue(new Error("offline"));

  const screen = await render();
  const composer = await screen.findByRole("textbox", { name: "Write a message" });
  fireEvent.change(composer, { target: { value: "half a thought" } });
  await act(() => queryClient.invalidateQueries());

  expect(await screen.findByRole("alert")).toHaveTextContent(m.messages_load_error());
  expect(screen.getByText("still readable")).toBeVisible();
  // The same element: a remount would have dropped selected images and voice notes.
  expect(screen.getByRole("textbox", { name: "Write a message" })).toBe(composer);

  expect(composer).toHaveValue("half a thought");

  api.thread.mockClear();
  fireEvent.click(screen.getByRole("button", { name: m.common_try_again() }));
  await waitFor(() => expect(api.thread).toHaveBeenCalledWith("c-1", null));
});

it("retries the older messages that failed to load, not the whole conversation", async () => {
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-1" />);
  seedThread(
    queryClient,
    "c-1",
    [pageMessage({ body: "newest" })],
    new Date(),
    false,
    OTHER,
    "older",
  );
  const page = (body: string, nextCursor: string | null) => ({
    conversationId: "c-1",
    lastReadAt: new Date(),
    hidden: false,
    group: null,
    user: null,
    items: [pageMessage({ body })],
    nextCursor,
  });
  let olderFails = true;
  api.thread.mockImplementation((_id, cursor) => {
    if (cursor === null) return Promise.resolve(page("newest", "older"));
    return olderFails
      ? Promise.reject(new RestApiError(429, { code: "TOO_MANY_REQUESTS", message: "Slow down." }))
      : Promise.resolve(page("from long ago", null));
  });

  const screen = await render();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  fireEvent.click(await screen.findByRole("button", { name: m.messages_load_older() }));
  expect(await screen.findByRole("alert")).toHaveTextContent(m.messages_load_error());
  olderFails = false;
  api.thread.mockClear();
  fireEvent.click(screen.getByRole("button", { name: m.common_try_again() }));

  expect(await screen.findByText("from long ago")).toBeVisible();
  expect(screen.getByText("newest")).toBeVisible();
  expect(api.thread.mock.calls.map(([, cursor]) => cursor)).toEqual(["older"]);
});

// Regression: every change to the list jumped back to a message still being
// sent, so nobody could read older ones while a photo or voice note uploaded.
it("shows a message as it is sent, then lets older ones load without jumping back to it", async () => {
  // A 400px window on 1000px of messages, each row 100px below the one before.
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1000);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return [...(this.parentElement?.children ?? [])].indexOf(this) * 100;
  });
  api.send.mockReturnValue(new Promise(() => {}));
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-1" />);
  const page = (bodies: string[], nextCursor: string | null) => ({
    conversationId: "c-1",
    lastReadAt: new Date(),
    hidden: false,
    group: null,
    user: null,
    items: bodies.map((body) => pageMessage({ id: body, body })),
    nextCursor,
  });
  queryClient.setQueryData(messageThreadQueryOptions("c-1").queryKey, {
    pages: [page(["opened with"], "older")],
    pageParams: [undefined],
  });
  api.thread.mockImplementation((_id, cursor) =>
    Promise.resolve(
      cursor === null
        ? page(["opened with"], "older")
        : page(["a little later", "from long ago"], null),
    ),
  );
  const screen = await render();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  const thread = screen.getByText("opened with").closest<HTMLElement>(".overflow-y-auto");
  if (!thread) throw new Error("The thread has no scrolling pane");
  const scrollToTop = () => {
    thread.scrollTop = 0;
    fireEvent.scroll(thread);
  };

  scrollToTop();
  const composer = screen.getByRole("textbox", { name: "Write a message" });
  fireEvent.change(composer, { target: { value: "still sending" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await screen.findByText("still sending");
  expect(thread.scrollTop).toBe(1000);

  scrollToTop();
  fireEvent.click(screen.getByRole("button", { name: m.messages_load_older() }));
  await screen.findByText("from long ago");
  // Two rows came in above and the button left: what was being read is 100px lower.
  expect(thread.scrollTop).toBe(100);
});

// One click used to delete a message for good. The button that opens the dialog goes
// away with the message, which would leave focus at the top of the page.
it("asks before it deletes a message, and never loses the keyboard's place", async () => {
  const { queryClient, render } = makePane(
    <>
      <MessageThreadPane conversationId="c-1" />
      <GlobalDialogs />
    </>,
  );
  const now = new Date();
  const own = pageMessage({ id: "own", senderId: VIEWER, body: "sent too soon" });
  seedThread(queryClient, "c-1", [own], now);
  api.thread.mockResolvedValue({
    conversationId: "c-1",
    lastReadAt: now,
    hidden: false,
    user: { id: OTHER, name: "Other", username: "other", displayUsername: "Other", image: null },
    items: [own],
    nextCursor: null,
  });
  const user = userEvent.setup();
  const screen = await render();
  const opener = () => screen.getByRole("button", { name: m.messages_delete() });
  const confirm = () => screen.findByRole("button", { name: m.messages_delete_submit() });
  const rowOf = (text: string) => screen.getByText(text).closest("[data-slot='message-row']");

  await user.click(opener());
  await screen.findByRole("dialog", { name: m.messages_delete_title() });
  await user.keyboard("{Escape}");
  await waitFor(() => expect(opener()).toHaveFocus());
  expect(api.remove).not.toHaveBeenCalled();

  let refuse!: (error: Error) => void;
  api.remove.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
  await user.click(opener());
  await user.click(await confirm());
  await screen.findByText(m.messages_tombstone());
  refuse(new Error("refused"));
  await screen.findByRole("alert");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(rowOf("sent too soon")?.contains(document.activeElement)).toBe(true));

  api.remove.mockResolvedValueOnce({ id: "own", conversationId: "c-1", deletedAt: now });
  await user.click(opener());
  await user.click(await confirm());
  await waitFor(() => expect(rowOf(m.messages_tombstone())).toHaveFocus());
  expect(api.remove).toHaveBeenLastCalledWith("own");
  expect(screen.queryByText("sent too soon")).not.toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("does not offer to delete a message that is still being sent", async () => {
  api.send.mockReturnValue(new Promise(() => {}));
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-1" />);
  seedThread(queryClient, "c-1", [], new Date());
  api.thread.mockReturnValue(new Promise(() => {}));
  const screen = await render();

  fireEvent.change(screen.getByRole("textbox", { name: "Write a message" }), {
    target: { value: "on its way" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("on its way")).toBeVisible();
  expect(screen.queryByRole("button", { name: m.messages_delete() })).not.toBeInTheDocument();
});

it("announces a message from someone else, but not old ones or the viewer's own", async () => {
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-1" />);
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 12, minute));
  const opened = pageMessage({ createdAt: at(10) });
  seedThread(queryClient, "c-1", [opened], at(59));
  const screen = await render();
  // The composer has a status of its own, after this one.
  const [status] = screen.getAllByRole("status");
  expect(status).toBeEmptyDOMElement();

  // What "Load older" brings, and a message the viewer sent.
  const older = pageMessage({ body: "from long ago", createdAt: at(1) });
  const own = pageMessage({ body: "mine", senderId: VIEWER, createdAt: at(11) });
  seedThread(queryClient, "c-1", [own, opened, older], at(59));
  await screen.findByText("from long ago");
  expect(screen.getByText("mine")).toBeVisible();
  expect(status).toBeEmptyDOMElement();

  const reply = pageMessage({ senderName: "Casey", createdAt: at(12) });
  seedThread(queryClient, "c-1", [reply, own, opened], at(59));
  await waitFor(() => expect(status).toHaveTextContent("New message from Casey"));

  // The next one has the same words, so it comes in a new element to be announced again.
  const first = status.firstElementChild;
  const next = pageMessage({ senderName: "Casey", createdAt: at(13) });
  seedThread(queryClient, "c-1", [next, reply, own, opened], at(59));
  await waitFor(() => expect(status.firstElementChild).not.toBe(first));
  expect(status).toHaveTextContent("New message from Casey");
});

it("refuses to send past the length limit, and says by how much", async () => {
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-1" />);
  seedThread(queryClient, "c-1", [], new Date());
  const screen = await render();
  const composer = await screen.findByRole("textbox", { name: "Write a message" });
  // What a returned message above newer text can add up to.
  fireEvent.change(composer, { target: { value: "x".repeat(MESSAGE_BODY_MAX_LENGTH + 3) } });

  expect(screen.getByText("-3")).toBeVisible();
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  fireEvent.change(composer, { target: { value: "x".repeat(MESSAGE_BODY_MAX_LENGTH) } });
  expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
});

it("does not send on the Enter that accepts composed text, in Safari either", async () => {
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-ime" />);
  seedThread(queryClient, "c-ime", [pageMessage()], new Date());
  const composer = (await render()).getByRole("textbox", { name: "Write a message" });
  fireEvent.change(composer, { target: { value: "にほん" } });

  fireEvent.keyDown(composer, { key: "Enter", keyCode: 229 });

  expect(composer).toHaveValue("にほん");
  expect(api.send).not.toHaveBeenCalled();
});

it("switching conversations starts from an empty composer — a draft never crosses recipients", async () => {
  const { queryClient, render } = makePane(<ConversationSwitcher />);
  const now = new Date();
  // Distinct recipients: drafts are keyed by recipient (so a draft typed in
  // one conversation can follow the viewer into that person's thread), and
  // the switcher must still land on an empty composer for a different one.
  seedThread(queryClient, "a", [], now, false, "user-a");
  seedThread(queryClient, "b", [], now, false, "user-b");
  api.thread.mockImplementation((conversationId: string) =>
    Promise.resolve({
      conversationId,
      lastReadAt: now,
      user: {
        id: conversationId === "a" ? "user-a" : "user-b",
        name: "Other Person",
        username: "other",
        displayUsername: "Other",
        image: null,
      },
      items: [],
      nextCursor: null,
    }),
  );

  const screen = await render();
  const composer = () => screen.getByRole("textbox", { name: "Write a message" });
  await waitFor(() => expect(composer()).toBeVisible());

  fireEvent.change(composer(), { target: { value: "meant for A only" } });
  expect(composer()).toHaveValue("meant for A only");

  // The keyed remount inside the tree — exactly what the route does on a
  // conversation switch. The new composer starts empty.
  fireEvent.click(screen.getByRole("button", { name: "switch to b" }));
  await waitFor(() => expect(composer()).toHaveValue(""));
});

it.each([true, false])("a first message hands over its draft and focus: %s", async (focused) => {
  // The new-message pane's send: the conversation id arrives with the
  // message, and the URL moves to the real thread. Three contracts: the
  // thread's cache is seeded with the sent message (no skeleton
  // round-trip), text typed around the remount is still in the composer
  // when the thread pane mounts, and typing goes on without a click there.
  api.conversationWith.mockResolvedValue({
    conversationId: null,
    hidden: false,
    user: {
      id: OTHER,
      name: "Other Person",
      username: "other",
      displayUsername: "Other",
      image: null,
    },
  });
  api.unreadCount.mockResolvedValue({ unreadCount: 0, requestCount: 0 });
  api.send.mockResolvedValue({
    id: "server-row",
    conversationId: "c-new",
    senderId: VIEWER,
    body: "first contact",
    createdAt: new Date(),
  });
  api.thread.mockResolvedValue({
    conversationId: "c-new",
    lastReadAt: null,
    user: {
      id: OTHER,
      name: "Other Person",
      username: "other",
      displayUsername: "Other",
      image: null,
    },
    items: [
      {
        id: "server-row",
        senderId: VIEWER,
        body: "first contact",
        createdAt: new Date(),
        deletedAt: null,
      },
    ],
    nextCursor: null,
  });

  const { queryClient, render } = makePane(<NewMessagePane userId={OTHER} />);
  const screen = await render();
  const composer = () => screen.getByRole("textbox", { name: "Write a message" });
  await waitFor(() => expect(composer()).toBeVisible());

  if (focused) act(() => composer().focus());
  fireEvent.change(composer(), { target: { value: "first contact" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(api.send).toHaveBeenCalled());

  // The sent message is in the destination thread's cache under the exact
  // key its query mounts with.
  // SAFETY: the cache was seeded by `seedFirstMessageThread` one await ago —
  // the ThreadSeed shape is the one that function wrote.
  const seeded = queryClient.getQueryData(
    messageThreadQueryOptions("c-new").queryKey,
  ) as ThreadSeed;
  expect(seeded.pages[0].items.map((item) => item.id)).toEqual(["server-row"]);

  // The viewer keeps typing while the move happens, then the pane remounts
  // (what the route change does): the draft is still in the composer.
  fireEvent.change(composer(), { target: { value: "still typing" } });
  screen.unmount();
  const openThread = () =>
    renderWithProviders(<MessageThreadPane conversationId="c-new" />, {
      signedInAs: { id: VIEWER },
      queryClient,
      store: screen.store,
    });
  const second = await openThread();
  await waitFor(() => expect(second.getByText("first contact")).toBeVisible());
  await userEvent.keyboard(", and on");
  expect(second.getByRole("textbox", { name: "Write a message" })).toHaveValue(
    focused ? "still typing, and on" : "still typing",
  );

  // Once only: opened again later, the thread leaves the focus where it is.
  second.unmount();
  const later = await openThread();
  expect(later.getByRole("textbox", { name: "Write a message" })).not.toHaveFocus();
});

it("renders message media: image thumbnails, a voice player, and the video's processing/failed states", async () => {
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-media" />);
  seedThread(
    queryClient,
    "c-media",
    [
      pageMessage({
        id: "with-image",
        body: "",
        createdAt: new Date(100),
        attachments: [
          {
            id: "att-image",
            kind: "image",
            url: "/media/messages/m1/a1.png",
            contentType: "image/png",
            byteSize: 10,
            position: 0,
            width: 2,
            height: 2,
            durationMs: null,
            video: null,
          },
        ],
      }),
      pageMessage({
        id: "with-voice",
        body: "",
        createdAt: new Date(200),
        attachments: [
          {
            id: "att-voice",
            kind: "voice",
            url: "/media/messages/m2/a2.webm",
            contentType: "audio/webm",
            byteSize: 10,
            position: 0,
            width: null,
            height: null,
            durationMs: 42_000,
            video: null,
          },
        ],
      }),
      pageMessage({
        id: "with-processing-video",
        body: "",
        createdAt: new Date(300),
        attachments: [
          {
            id: "att-video",
            kind: "video",
            url: "/media/videos/v1/master.m3u8",
            contentType: "application/vnd.apple.mpegurl",
            byteSize: 10,
            position: 0,
            width: null,
            height: null,
            durationMs: null,
            video: {
              state: "queued",
              duration: 0,
              posterUrl: "/media/videos/v1/cover.jpg",
              previewUrl: "/media/videos/v1/previews.vtt",
              captionUrl: null,
              captionLanguage: null,
            },
          },
        ],
      }),
    ],
    new Date(500),
  );
  // The pane renders from the FETCHED page — the mock returns the items.
  api.thread.mockResolvedValue({
    conversationId: "c-media",
    lastReadAt: new Date(500),
    hidden: false,
    user: {
      id: OTHER,
      name: "Other Person",
      username: "other",
      displayUsername: "Other",
      image: null,
    },
    items: [
      pageMessage({
        id: "with-image",
        body: "",
        createdAt: new Date(100),
        attachments: [
          {
            id: "att-image",
            kind: "image",
            url: "/media/messages/m1/a1.png",
            contentType: "image/png",
            byteSize: 10,
            position: 0,
            width: 2,
            height: 2,
            durationMs: null,
            video: null,
          },
        ],
      }),
      pageMessage({
        id: "with-voice",
        body: "",
        createdAt: new Date(200),
        attachments: [
          {
            id: "att-voice",
            kind: "voice",
            url: "/media/messages/m2/a2.webm",
            contentType: "audio/webm",
            byteSize: 10,
            position: 0,
            width: null,
            height: null,
            durationMs: 42_000,
            video: null,
          },
        ],
      }),
      pageMessage({
        id: "with-processing-video",
        body: "",
        createdAt: new Date(300),
        attachments: [
          {
            id: "att-video",
            kind: "video",
            url: "/media/videos/v1/master.m3u8",
            contentType: "application/vnd.apple.mpegurl",
            byteSize: 10,
            position: 0,
            width: null,
            height: null,
            durationMs: null,
            video: {
              state: "queued",
              duration: 0,
              posterUrl: "/media/videos/v1/cover.jpg",
              previewUrl: "/media/videos/v1/previews.vtt",
              captionUrl: null,
              captionLanguage: null,
            },
          },
        ],
      }),
    ],
    nextCursor: null,
  });
  const screen = await render();

  // The image rides the shared full-size viewer as a lazy thumbnail.
  const image = await screen.findByRole("img", {
    name: m.messages_media_image_label({ name: "1" }),
  });
  expect(image).toHaveAttribute("src", "/media/messages/m1/a1.png");
  // The voice note is one self-contained play control with its declared length.
  expect(screen.getByRole("button", { name: m.messages_voice_play() })).toBeVisible();
  expect(screen.getByText("0:42")).toBeVisible();
  // A queued video renders the bounded processing state, never a player.
  expect(screen.getByText(m.messages_video_processing())).toBeVisible();
  expect(screen.queryByTitle(m.video_player_label())).toBeNull();
});

it("renders a failed video attachment as unavailable, not as a player", async () => {
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-failed" />);
  seedThread(
    queryClient,
    "c-failed",
    [
      pageMessage({
        id: "with-failed-video",
        body: "",
        createdAt: new Date(100),
        attachments: [
          {
            id: "att-failed",
            kind: "video",
            url: "/media/videos/v2/master.m3u8",
            contentType: "application/vnd.apple.mpegurl",
            byteSize: 10,
            position: 0,
            width: null,
            height: null,
            durationMs: null,
            video: {
              state: "failed",
              duration: 0,
              posterUrl: "/media/videos/v2/cover.jpg",
              previewUrl: "/media/videos/v2/previews.vtt",
              captionUrl: null,
              captionLanguage: null,
            },
          },
        ],
      }),
    ],
    null,
  );
  api.thread.mockResolvedValue({
    conversationId: "c-failed",
    lastReadAt: null,
    hidden: false,
    user: {
      id: OTHER,
      name: "Other Person",
      username: "other",
      displayUsername: "Other",
      image: null,
    },
    items: [
      pageMessage({
        id: "with-failed-video",
        body: "",
        createdAt: new Date(100),
        attachments: [
          {
            id: "att-failed",
            kind: "video",
            url: "/media/videos/v2/master.m3u8",
            contentType: "application/vnd.apple.mpegurl",
            byteSize: 10,
            position: 0,
            width: null,
            height: null,
            durationMs: null,
            video: {
              state: "failed",
              duration: 0,
              posterUrl: "/media/videos/v2/cover.jpg",
              previewUrl: "/media/videos/v2/previews.vtt",
              captionUrl: null,
              captionLanguage: null,
            },
          },
        ],
      }),
    ],
    nextCursor: null,
  });
  const screen = await render();
  await waitFor(() => expect(screen.getByText(m.messages_video_failed())).toBeVisible());
});

it("keeps the caption unsendable until the selected video upload finishes", async () => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:video-test");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const conversationId = "uploading-video";
  const queryClient = createTestQueryClient();
  const store = createStore();
  const draftAtom = videoDraftAtomFamily(`message:${OTHER}`);
  const draft = {
    selectionId: "selection",
    file: new File(["video"], "clip.mp4", { type: "video/mp4" }),
    videoId: "video-id",
    status: "uploading" as const,
    bytes: 0,
    controller: new AbortController(),
  };
  store.set(draftAtom, draft);
  seedThread(queryClient, conversationId, [], null);
  api.thread.mockResolvedValue({
    conversationId,
    lastReadAt: null,
    hidden: false,
    user: { id: OTHER, name: "Other", username: "other", displayUsername: "Other", image: null },
    items: [],
    nextCursor: null,
  });
  const screen = await renderWithProviders(<MessageThreadPane conversationId={conversationId} />, {
    store,
    queryClient,
    signedInAs: { id: VIEWER },
  });
  fireEvent.change(await screen.findByRole("textbox"), { target: { value: "caption" } });
  expect(screen.getByRole("button", { name: m.messages_send() })).toBeDisabled();
  act(() => store.set(draftAtom, { ...draft, status: "uploaded" }));
  expect(screen.getByRole("button", { name: m.messages_send() })).toBeEnabled();
});

const VALID_PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);

it("locks draft image removal while a selection is still processing", async () => {
  const realProcessor = createPostAttachment;
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:draft");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  installTestPostAttachment((file: File) => Promise.resolve(file));
  try {
    const conversationId = "image-lock";
    const queryClient = createTestQueryClient();
    seedThread(queryClient, conversationId, [], null);
    api.thread.mockResolvedValue({
      conversationId,
      lastReadAt: null,
      hidden: false,
      user: { id: OTHER, name: "Other", username: "other", displayUsername: "Other", image: null },
      items: [],
      nextCursor: null,
    });
    const screen = await renderWithProviders(
      <MessageThreadPane conversationId={conversationId} />,
      { store: createStore(), queryClient, signedInAs: { id: VIEWER } },
    );
    const user = userEvent.setup();
    const select = async (name: string) => {
      await user.click(await screen.findByRole("button", { name: m.post_add_media() }));
      fireEvent.change(screen.getByLabelText(m.post_media_choose()), {
        target: { files: [new File([VALID_PNG_BYTES], name, { type: "image/png" })] },
      });
    };

    await select("first.png");
    expect(
      await screen.findByRole("button", { name: m.messages_attachment_remove() }),
    ).toBeEnabled();

    let release: (() => void) | null = null;
    installTestPostAttachment(
      (file: File) =>
        new Promise<File>((resolve) => {
          release = () => resolve(file);
        }),
    );
    await select("second.png");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: m.messages_attachment_remove() })).toBeDisabled(),
    );

    // The processor runs only after the file bytes are read; release it once it is held.
    await waitFor(() => expect(release).not.toBeNull());
    act(() => release?.());
    await waitFor(() => {
      const buttons = screen.getAllByRole("button", { name: m.messages_attachment_remove() });
      expect(buttons).toHaveLength(2);
      for (const button of buttons) expect(button).toBeEnabled();
    });
  } finally {
    installTestPostAttachment(realProcessor);
  }
});

it("says it is preparing an image, and stops on cancel or when the conversation is left", async () => {
  const realProcessor = createPostAttachment;
  const signals: AbortSignal[] = [];
  installTestPostAttachment(
    (_file: File, signal: AbortSignal) =>
      new Promise<File>((_, reject) => {
        signals.push(signal);
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  );
  try {
    const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-1" />);
    seedThread(queryClient, "c-1", [], new Date());
    api.thread.mockReturnValue(new Promise(() => {}));
    const screen = await render();
    const user = userEvent.setup();
    const select = async () => {
      await user.click(screen.getByRole("button", { name: m.post_add_media() }));
      fireEvent.change(screen.getByLabelText(m.post_media_choose()), {
        target: { files: [new File([VALID_PNG_BYTES], "slow.png", { type: "image/png" })] },
      });
      expect(screen.getByText(m.post_image_preparing())).toHaveAttribute("role", "status");
    };

    await select();
    await waitFor(() => expect(signals).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: m.common_cancel() }));
    expect(signals[0].aborted).toBe(true);
    expect(screen.queryByText(m.post_image_preparing())).not.toBeInTheDocument();

    await select();
    await waitFor(() => expect(signals).toHaveLength(2));
    screen.unmount();
    expect(signals[1].aborted).toBe(true);
  } finally {
    installTestPostAttachment(realProcessor);
  }
});

/** jsdom's `document.visibilityState` is "visible"; tests stub it and the tab-return event. */
function setVisibility(state: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function renderUnreadThread(visibility: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  const unread = pageMessage({ id: "unread-while-away", createdAt: new Date(100) });
  const { queryClient, render } = makePane(<MessageThreadPane conversationId="c-away" />);
  seedThread(queryClient, "c-away", [unread], null);
  api.thread.mockResolvedValue({
    conversationId: "c-away",
    lastReadAt: null,
    user: { id: OTHER, name: "Other", username: "other", displayUsername: "Other", image: null },
    items: [unread],
    nextCursor: null,
  });
  const screen = await render();
  await waitFor(() => expect(screen.getByText("text")).toBeVisible());
  return screen;
}

it("marks the newest message read when the tab becomes visible again", async () => {
  try {
    await renderUnreadThread("hidden");
    // A background tab must not burn the reader's unread state ...
    expect(api.markRead).not.toHaveBeenCalled();

    // ... but returning to it acknowledges what arrived meanwhile, with no new data.
    act(() => setVisibility("visible"));
    await waitFor(() => expect(api.markRead).toHaveBeenCalledTimes(1));
    expect(api.markRead).toHaveBeenCalledWith("c-away", { lastSeenMessageId: "unread-while-away" });
  } finally {
    // @ts-expect-error -- drop the own-property stub so jsdom's prototype getter shows again.
    delete document.visibilityState;
  }
});

it("retries a failed mark-read on the next return to the tab, and never loops on its own", async () => {
  try {
    api.markRead.mockRejectedValueOnce(new Error("offline"));
    await renderUnreadThread("visible");
    await waitFor(() => expect(api.markRead).toHaveBeenCalledTimes(1));
    // The failure settles without re-sending by itself.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.markRead).toHaveBeenCalledTimes(1);

    act(() => setVisibility("hidden"));
    act(() => setVisibility("visible"));
    await waitFor(() => expect(api.markRead).toHaveBeenCalledTimes(2));
    expect(api.markRead).toHaveBeenLastCalledWith("c-away", {
      lastSeenMessageId: "unread-while-away",
    });
  } finally {
    // @ts-expect-error -- drop the own-property stub so jsdom's prototype getter shows again.
    delete document.visibilityState;
  }
});
