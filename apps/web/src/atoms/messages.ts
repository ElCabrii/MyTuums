import type { QueryClient } from "@tanstack/react-query";
import { atom, type PrimitiveAtom } from "jotai";
import { atomFamily } from "jotai-family";
import {
  atomWithInfiniteQuery,
  atomWithMutation,
  atomWithQuery,
  queryClientAtom,
} from "jotai-tanstack-query";
import { toast } from "sonner";
import { m } from "@/paraglide/messages.js";
import { store } from "@/lib/store";
import { removeRows, restoreRows } from "@/lib/optimistic-rows";
import type {
  ConversationItem,
  MessageItem,
  MessageRequestItem,
  SentMessage,
} from "@/lib/api-types";
import { deleteMessageDialogAtom } from "@/atoms/dialog-targets";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import { viewerIdAtom } from "@/atoms/session";
import {
  acceptMessageRequest,
  declineMessageRequest,
  deleteMessage,
  hideConversation,
  markConversationRead,
  sendMessage,
} from "@/api/generated/api";
import type { DeleteMessage200 } from "@/api/generated/model";
import { hydrateOptionalDate, hydrateSentMessage } from "@/api/rest-dates";
import {
  conversationWithQueryOptions,
  conversationsQueryKeyPrefix,
  conversationsQueryOptions,
  isMessageThreadKey,
  messageRequestsQueryKeyPrefix,
  messageRequestsQueryOptions,
  messageThreadKeyPrefix,
  messageThreadQueryOptions,
  messagesUnreadQueryOptions,
} from "@/lib/query-definitions";

/**
 * The private-message surface's client state (issue #408): the inbox and
 * request feeds, the badge counts, one thread family per conversation, and
 * the mutations that patch caches rather than refetch — the same contract
 * `atoms/notifications.ts` set.
 *
 * Freshness beyond that is push-shaped: `hooks/use-message-events.ts`
 * subscribes to `/events/messages` and invalidates these same keys, and the
 * QueryClient's focus refetch covers the rest. Nothing here polls.
 */

/** The inbox feed — the `/messages` list pane. */
export const conversationsAtom = atomWithInfiniteQuery((get) => ({
  ...conversationsQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

/** The message-request feed — the `/messages/requests` page. */
export const messageRequestsAtom = atomWithInfiniteQuery((get) => ({
  ...messageRequestsQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

/** The badge plus the requests entry's own count. Mounts with the header. */
export const messagesUnreadAtom = atomWithQuery((get) => ({
  ...messagesUnreadQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

/**
 * One thread query per conversation. Primitive string param (Map lookup, no
 * comparator), no `setShouldRemove` — same reasoning as `threadAtomFamily`.
 * Sign-out sweeps it (`clearMessageThreadFamily`, registered in
 * `atoms/session-teardown.ts`).
 */
export const messageThreadFamily = atomFamily((conversationId: string) =>
  atomWithInfiniteQuery((get) => ({
    ...messageThreadQueryOptions(conversationId),
    enabled: get(protectedProductReadyAtom),
  })),
);

/** Drops every thread this family created — called from `clearViewerState`. */
export function clearMessageThreadFamily(): void {
  for (const conversationId of messageThreadFamily.getParams()) {
    messageThreadFamily.remove(conversationId);
  }
  for (const userId of conversationWithFamily.getParams()) {
    conversationWithFamily.remove(userId);
  }
}

/**
 * The "which conversation do I have with this user" lookup, one atom per
 * target user — the `/messages/new/$userId` pane's first read. Swept with the
 * threads: the answer is viewer-relative (a hidden side answers null).
 */
export const conversationWithFamily = atomFamily((userId: string) =>
  atomWithQuery((get) => ({
    ...conversationWithQueryOptions(userId),
    enabled: get(protectedProductReadyAtom),
  })),
);

/** A thread row as it lives in the cache; `pending` marks an optimistic send. */
export type ThreadItem = MessageItem & { pending?: boolean; pendingMedia?: PendingMedia };
type ThreadCache = { pages: Array<{ items: ThreadItem[]; nextCursor: string | null }> };
let messageAccessGeneration = 0;

/** Revocation also invalidates rollback snapshots captured by in-flight mutations. */
export function revokeMessageAccess(): void {
  messageAccessGeneration += 1;
}

/** Pending callbacks can outlive logout, so ownership belongs to each invocation. */
interface MessageMutationContext {
  viewerId: string | undefined;
  rollback?: Rollback;
}

/**
 * What a failed mutation undoes, scoped to the entity it changed. `generation`
 * is the revocation counter at `onMutate` time; `keys` are the caches the
 * undo would write, invalidated instead when access was revoked meanwhile.
 */
interface Rollback {
  generation: number;
  keys: ReadonlyArray<readonly unknown[]>;
  undo: () => void;
}

/**
 * Direct drafts key by recipient; group drafts key by `group:<conversationId>`.
 * One draft per destination, in memory: it survives the new-message → thread
 * transition (both composers key the same recipient id) instead of being
 * wiped by the remount mid-typing, and it survives leaving and returning to
 * a conversation. Distinct destination keys keep drafts from crossing into
 * another conversation. Swept at
 * sign-out with the rest of the viewer's state.
 */
export const messageDraftAtomFamily = atomFamily<string, PrimitiveAtom<string>>(() => atom(""));

export const messageDraftKey = (to: { recipientId?: string; conversationId?: string }): string =>
  to.recipientId ?? `group:${to.conversationId}`;

export const messageDraftFor = (key: string): string => store.get(messageDraftAtomFamily(key));

export const setMessageDraft = (key: string, body: string): void =>
  store.set(messageDraftAtomFamily(key), body);

/**
 * The conversation a first message has just opened, while its own composer has
 * yet to take the focus over from the new-message page's.
 */
export const composerFocusAtom = atom<string | null>(null);

/** The failed messages at the top of each draft, in the order they were sent. */
const returnedMessages = new Map<string, Array<{ order: number; body: string }>>();
let sendCount = 0;

/**
 * Puts a failed message's text back above whatever the box holds now. Several
 * can fail in any order, so the ones already returned are recognised at the
 * top of the draft and this one takes its place among them.
 */
function returnToDraft(key: string, order: number, body: string): void {
  if (!body) return;
  let rest = messageDraftFor(key);
  let returned = returnedMessages.get(key) ?? [];
  const top = returned.map((message) => message.body).join("\n");
  // Edited or sent since: it is the person's own text now.
  if (rest !== top && !rest.startsWith(`${top}\n`)) returned = [];
  else rest = rest.slice(top.length + 1);

  returned = [...returned, { order, body }].sort((a, b) => a.order - b.order);
  returnedMessages.set(key, returned);
  setMessageDraft(
    key,
    [...returned.map((message) => message.body), rest].filter(Boolean).join("\n"),
  );
}

/** Part of the sign-out sweep (`atoms/session-teardown.ts`). */
export function clearMessageDrafts(): void {
  returnedMessages.clear();
  for (const key of messageDraftAtomFamily.getParams()) {
    setMessageDraft(key, "");
    messageDraftAtomFamily.remove(key);
  }
}

/**
 * Seeds the destination thread's cache at first contact, so the move from
 * `/messages/new/$userId` to the real thread renders the sent message
 * immediately instead of through a skeleton round-trip; the query's
 * background refetch reconciles with the server right behind it. The key
 * comes from the query options themselves — the one guaranteed-exact shape
 * for the infinite query the thread route mounts.
 */
export function seedFirstMessageThread(
  queryClient: QueryClient,
  conversationId: string,
  user: ConversationItem["user"],
  message: SentMessage,
): void {
  queryClient.setQueryData(messageThreadQueryOptions(conversationId).queryKey, {
    pages: [
      {
        conversationId,
        lastReadAt: null,
        hidden: false,
        group: null,
        user,
        items: [{ ...message, senderName: "", senderDeleted: false, deletedAt: null }],
        nextCursor: null,
      },
    ],
    pageParams: [undefined],
  });
}

type InboxCache = { pages: Array<{ items: ConversationItem[] }> };

/**
 * Runs a mutation's entity-scoped undo — unless the viewer changed (a late
 * callback must never write the previous viewer's pages back) or message
 * access was revoked since `onMutate`, when the affected caches refetch
 * instead.
 */
function rollbackIfCurrent(
  queryClient: QueryClient,
  currentViewerId: string | undefined,
  context: MessageMutationContext | undefined,
): void {
  const rollback = context?.rollback;
  if (!context?.viewerId || currentViewerId !== context.viewerId || !rollback) return;
  if (rollback.generation !== messageAccessGeneration) {
    for (const queryKey of rollback.keys) void queryClient.invalidateQueries({ queryKey });
    return;
  }
  rollback.undo();
}

interface SendVariables {
  recipientId?: string;
  body: string;
  /** The open thread the composer sits in, when there is one. */
  conversationId?: string;
  /**
   * The wire shape of `POST /api/v1/messages` (one media GROUP per message)
   * plus the conversationId for a group destination. Direct sends retain
   * recipientId; their optional conversationId scopes the optimistic cache.
   */
  images?: File[];
  voice?: File;
  voiceDurationMs?: number;
  videoId?: string;
}

/**
 * What an optimistic row shows while the send is in flight. The real
 * attachments arrive with the server's row; these placeholders only have to
 * say what kind of media is coming.
 */
export type PendingMedia =
  { kind: "images"; count: number } | { kind: "voice"; durationMs: number } | { kind: "video" };

function pendingMediaOf(variables: SendVariables): PendingMedia | undefined {
  if (variables.images?.length) return { kind: "images", count: variables.images.length };
  if (variables.voice) return { kind: "voice", durationMs: variables.voiceDurationMs ?? 0 };
  if (variables.videoId) return { kind: "video" };
  return undefined;
}

/**
 * The key prefix of ONE conversation's thread query. Partial matching (the
 * same mechanism the `*KeyPrefix` constants rely on) selects exactly that
 * conversation's pages — never another thread's cache, which
 * `isMessageThreadKey` would also match.
 */
function threadKeyOf(conversationId: string) {
  return messageThreadKeyPrefix(conversationId);
}

/**
 * Sends one message. Inside an open thread the row appends optimistically and
 * rolls back on refusal; on success the server's row replaces every pending
 * one — reconciliation, not refetch, the response is authoritative — and the
 * inbox list re-derives from the server (its ordering is the conversation's,
 * which the client can patch toward but not re-sort honestly).
 *
 * Every cache write is scoped to the destination conversation's key: the
 * thread family holds one query per conversation, and an unscoped prefix
 * would append this message to every cached thread. Reconciliation is also
 * idempotent by server id — the SSE push can refetch the committed message
 * into the cache before the send response lands, and prepending it twice
 * would show the same row side by side.
 *
 * A failure hands the text back and says so from here, not from the composer's
 * `mutate` call: per-call callbacks never run once the composer has unmounted,
 * and leaving the chat then lost the message without a word.
 */
export const sendMessageAtom = atomWithMutation<
  SentMessage,
  SendVariables,
  Error,
  MessageMutationContext & { order: number }
>((get) => {
  const queryClient = get(queryClientAtom);

  return {
    mutationFn: (variables) => sendMessage(variables).then(hydrateSentMessage),
    onMutate: ({ conversationId, body, ...media }) => {
      const viewerId = get(viewerIdAtom);
      const order = (sendCount += 1);
      if (!conversationId || !viewerId) return { viewerId, order };
      const key = threadKeyOf(conversationId);
      void queryClient.cancelQueries({ queryKey: key });
      const optimisticId = `optimistic-${crypto.randomUUID()}`;
      const pendingMedia = pendingMediaOf({ body, ...media });
      queryClient.setQueriesData<ThreadCache>({ queryKey: key }, (data) =>
        data
          ? {
              ...data,
              pages: data.pages.map((page, index) =>
                index === 0
                  ? {
                      ...page,
                      // The optimistic id is discarded on reconciliation;
                      // `pending` is what the success path keys on.
                      items: [
                        {
                          id: optimisticId,
                          senderId: viewerId,
                          senderName: "",
                          senderDeleted: false,
                          body,
                          createdAt: new Date(),
                          deletedAt: null,
                          attachments: [],
                          pending: true,
                          pendingMedia,
                        },
                        ...page.items,
                      ],
                    }
                  : page,
              ),
            }
          : data,
      );
      return {
        viewerId,
        order,
        rollback: {
          generation: messageAccessGeneration,
          keys: [key],
          // Only the optimistic row leaves; rows that landed while the send
          // was in flight stay in the thread.
          undo: () => {
            queryClient.setQueriesData<ThreadCache>({ queryKey: key }, (data) =>
              data
                ? {
                    ...data,
                    pages: data.pages.map((page) => ({
                      ...page,
                      items: page.items.filter((item) => item.id !== optimisticId),
                    })),
                  }
                : data,
            );
          },
        },
      };
    },
    onError: (_error, variables, context) => {
      const viewerId = get(viewerIdAtom);
      rollbackIfCurrent(queryClient, viewerId, context);
      if (!context?.viewerId || viewerId !== context.viewerId) return;
      returnToDraft(messageDraftKey(variables), context.order, variables.body);
      toast.error(m.messages_send_error());
    },
    onSuccess: (message, _variables, context) => {
      if (!context?.viewerId || get(viewerIdAtom) !== context.viewerId) return;
      const key = threadKeyOf(message.conversationId);
      queryClient.setQueriesData<ThreadCache>({ queryKey: key }, (data) =>
        data
          ? {
              ...data,
              pages: data.pages.map((page, index) =>
                index === 0
                  ? {
                      ...page,
                      items: [
                        { ...message, senderName: "", senderDeleted: false, deletedAt: null },
                        // Drop the optimistic row AND any copy the SSE-driven
                        // refetch may already have landed — one message, once.
                        ...page.items.filter((item) => !item.pending && item.id !== message.id),
                      ],
                    }
                  : page,
              ),
            }
          : data,
      );
      void queryClient.invalidateQueries({ queryKey: conversationsQueryKeyPrefix });
      void queryClient.invalidateQueries({ queryKey: messagesUnreadQueryOptions().queryKey });
    },
  };
});

interface DeleteMessageVariables {
  messageId: string;
}

/**
 * Tombstones the caller's own message: the thread row's body redacts and the
 * tombstone marker lands optimistically, rolling back only if the server
 * refuses. The badge and the inbox previews refresh from the server — a
 * tombstone can retire an unread message, which the client cannot derive.
 */
export const deleteMessageAtom = atomWithMutation<
  DeleteMessage200,
  DeleteMessageVariables,
  Error,
  MessageMutationContext
>((get) => {
  const queryClient = get(queryClientAtom);

  return {
    mutationFn: ({ messageId }) => deleteMessage(messageId),
    onMutate: ({ messageId }) => {
      const threads = {
        predicate: (query: { queryKey: readonly unknown[] }) => isMessageThreadKey(query.queryKey),
      };
      void queryClient.cancelQueries(threads);
      // The rows this delete tombstones, by cache: the rollback restores
      // exactly these, leaving every other thread and row as it is now.
      const originals: Array<[readonly unknown[], ThreadItem]> = [];
      for (const [queryKey, data] of queryClient.getQueriesData<ThreadCache>(threads)) {
        for (const page of data?.pages ?? []) {
          for (const item of page.items) {
            if (item.id === messageId) originals.push([queryKey, item]);
          }
        }
      }
      queryClient.setQueriesData<ThreadCache>(threads, (data) =>
        data
          ? {
              ...data,
              pages: data.pages.map((page) => ({
                ...page,
                items: page.items.map((item) =>
                  item.id === messageId
                    ? {
                        ...item,
                        body: null,
                        // The projection hides attachments with the body.
                        attachments: [],
                        deletedAt: item.deletedAt ?? new Date(),
                      }
                    : item,
                ),
              })),
            }
          : data,
      );
      return {
        viewerId: get(viewerIdAtom),
        rollback: {
          generation: messageAccessGeneration,
          keys: originals.map(([queryKey]) => queryKey),
          undo: () => {
            for (const [queryKey, original] of originals) {
              queryClient.setQueryData<ThreadCache>(queryKey, (data) =>
                data
                  ? {
                      ...data,
                      pages: data.pages.map((page) => ({
                        ...page,
                        items: page.items.map((item) =>
                          item.id === original.id ? original : item,
                        ),
                      })),
                    }
                  : data,
              );
            }
          },
        },
      };
    },
    onError: (_error, { messageId }, context) => {
      const viewerId = get(viewerIdAtom);
      rollbackIfCurrent(queryClient, viewerId, context);
      if (!context?.viewerId || viewerId !== context.viewerId) return;
      // Its dialog shows the error, unless it was closed while the request waited offline.
      if (get(deleteMessageDialogAtom) !== messageId) toast.error(m.messages_delete_error());
    },
    onSuccess: (_message, _variables, context) => {
      if (!context?.viewerId || get(viewerIdAtom) !== context.viewerId) return;
      void queryClient.invalidateQueries({ queryKey: conversationsQueryKeyPrefix });
      void queryClient.invalidateQueries({ queryKey: messagesUnreadQueryOptions().queryKey });
    },
  };
});

interface MarkReadVariables {
  conversationId: string;
  lastSeenMessageId: string;
}

/**
 * Advances the thread's read cursor through the newest DISPLAYED message.
 * The list row's unread count and cursor patch from the mutation's
 * authoritative answer; the badge refetches (it sums every conversation, and
 * one row's change does not derive the new total).
 */
export const markThreadReadAtom = atomWithMutation<
  { lastReadAt: Date | null; advanced: boolean },
  MarkReadVariables,
  Error,
  MessageMutationContext
>((get) => {
  const queryClient = get(queryClientAtom);

  return {
    mutationFn: ({ conversationId, lastSeenMessageId }) =>
      markConversationRead(conversationId, { lastSeenMessageId }).then((result) => ({
        ...result,
        lastReadAt: hydrateOptionalDate(result.lastReadAt),
      })),
    onMutate: () => ({ viewerId: get(viewerIdAtom) }),
    onSuccess: (result, variables, context) => {
      if (!context?.viewerId || get(viewerIdAtom) !== context.viewerId) return;
      queryClient.setQueriesData<InboxCache>({ queryKey: conversationsQueryKeyPrefix }, (data) =>
        data
          ? {
              ...data,
              pages: data.pages.map((page) => ({
                ...page,
                items: page.items.map((item) =>
                  item.conversationId === variables.conversationId
                    ? { ...item, unreadCount: 0, lastReadAt: result.lastReadAt }
                    : item,
                ),
              })),
            }
          : data,
      );
      void queryClient.invalidateQueries({ queryKey: messagesUnreadQueryOptions().queryKey });
    },
  };
});

/** The requests feed's optimistic removal — shared by accept and decline. */
function removeRequestRow(
  queryClient: QueryClient,
  conversationId: string,
  viewerId: string | undefined,
): MessageMutationContext {
  const key = messageRequestsQueryKeyPrefix;
  const removed = removeRows<MessageRequestItem>(
    queryClient,
    key,
    (item) => item.conversationId,
    (item) => item.conversationId === conversationId,
  );
  return {
    viewerId,
    rollback: {
      generation: messageAccessGeneration,
      keys: [key],
      undo: () => {
        restoreRows(queryClient, removed, (item) => item.conversationId);
      },
    },
  };
}

/**
 * Accepts a request: the row leaves the requests feed optimistically; the
 * inbox and both counts re-derive from the server.
 */
export const acceptRequestAtom = atomWithMutation<
  { conversationId: string },
  { conversationId: string },
  Error,
  MessageMutationContext
>((get) => {
  const queryClient = get(queryClientAtom);

  return {
    mutationFn: ({ conversationId }) => acceptMessageRequest(conversationId),
    onMutate: ({ conversationId }) =>
      removeRequestRow(queryClient, conversationId, get(viewerIdAtom)),
    onError: (_error, _variables, context) => {
      rollbackIfCurrent(queryClient, get(viewerIdAtom), context);
    },
    onSuccess: (_request, _variables, context) => {
      if (!context?.viewerId || get(viewerIdAtom) !== context.viewerId) return;
      void queryClient.invalidateQueries({ queryKey: conversationsQueryKeyPrefix });
      void queryClient.invalidateQueries({ queryKey: messagesUnreadQueryOptions().queryKey });
    },
  };
});

/**
 * Declines a request: the row leaves the feed and stays gone — silently; the
 * sender's side never learns. Idempotent server-side.
 */
export const declineRequestAtom = atomWithMutation<
  { conversationId: string },
  { conversationId: string },
  Error,
  MessageMutationContext
>((get) => {
  const queryClient = get(queryClientAtom);

  return {
    mutationFn: ({ conversationId }) => declineMessageRequest(conversationId),
    onMutate: ({ conversationId }) =>
      removeRequestRow(queryClient, conversationId, get(viewerIdAtom)),
    onError: (_error, _variables, context) => {
      rollbackIfCurrent(queryClient, get(viewerIdAtom), context);
    },
    onSuccess: (_request, _variables, context) => {
      if (!context?.viewerId || get(viewerIdAtom) !== context.viewerId) return;
      void queryClient.invalidateQueries({ queryKey: messagesUnreadQueryOptions().queryKey });
    },
  };
});

/** Hides a conversation from the inbox — the thread pane's "hide" action. */
export const hideConversationAtom = atomWithMutation<
  { conversationId: string },
  { conversationId: string },
  Error,
  MessageMutationContext
>((get) => {
  const queryClient = get(queryClientAtom);

  return {
    mutationFn: ({ conversationId }) => hideConversation(conversationId),
    onMutate: () => ({ viewerId: get(viewerIdAtom) }),
    onSuccess: (_result, variables, context) => {
      if (!context?.viewerId || get(viewerIdAtom) !== context.viewerId) return;
      queryClient.setQueriesData<InboxCache>({ queryKey: conversationsQueryKeyPrefix }, (data) =>
        data
          ? {
              ...data,
              pages: data.pages.map((page) => ({
                ...page,
                items: page.items.filter(
                  (item) => item.conversationId !== variables.conversationId,
                ),
              })),
            }
          : data,
      );
      messageThreadFamily.remove(variables.conversationId);
      void queryClient.invalidateQueries({ queryKey: messagesUnreadQueryOptions().queryKey });
    },
  };
});
