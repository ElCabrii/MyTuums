import { clearGroupDraft } from "@/atoms/message-groups";
import * as z from "zod/mini";
import { useEffect } from "react";
import { useAtomValue } from "jotai";
import { queryClientAtom } from "jotai-tanstack-query";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import { reportClientError } from "@/lib/monitoring";
import {
  conversationsQueryKeyPrefix,
  isMessageThreadKey,
  messageRequestsQueryKeyPrefix,
  messageThreadKeyPrefix,
  messagesUnreadQueryOptions,
} from "@/lib/query-definitions";

const conversationEventSchema = z.object({ conversationId: z.uuid() });
const BASE_RETRY_MS = 5_000;
const MAX_RETRY_MS = 300_000;
/** Fewer closed streams in a row than this is an ordinary deploy or blip. */
const REPORT_AFTER_FAILURES = 5;

/**
 * The real-time half of private messages (issue #408): one EventSource for
 * the whole app, opened only once the protected product is ready (session +
 * consent + onboarding — everything `/events/messages` authorizes) and
 * closed on unmount, which sign-out and the auth gates guarantee by
 * unmounting the signed-in tree.
 *
 * Events are thin invalidation notices carrying ids only. Each one
 * invalidates only the keys it can affect: `message` and `conversation`
 * refresh that conversation's thread (any loaded page), the inbox, the
 * requests feed and the counts; `read` and `unread` refresh the inbox and
 * counts only; an unreadable payload falls back to refreshing everything.
 * Postgres stays the source of truth — a missed push loses nothing.
 *
 * `onopen` is the recovery path, not a formality: it fires on the INITIAL
 * connection (closing the race between the first fetches and the first
 * events) and on every RECONNECT (EventSource retries per the server's
 * `retry:` hint after a dropped stream, a deploy, or the hub's stream
 * lifetime bound). Both moments refresh everything that could have changed
 * while no stream was connected. If the browser closes the stream for good
 * (an HTTP error status on reconnect), it is recreated after 5 s, doubling
 * to at most 5 minutes; a successful open resets the backoff. Focus refetch — the QueryClient default —
 * covers the in-between gaps the same way it always has.
 */
export function useMessageEvents(): void {
  const ready = useAtomValue(protectedProductReadyAtom);
  const queryClient = useAtomValue(queryClientAtom);

  useEffect(() => {
    if (!ready) return;
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let disposed = false;

    const invalidate = (queryKey: readonly unknown[]) =>
      void queryClient.invalidateQueries({ queryKey });
    const lists = () => {
      invalidate(conversationsQueryKeyPrefix);
      invalidate(messagesUnreadQueryOptions().queryKey);
    };
    const requests = () => invalidate(messageRequestsQueryKeyPrefix);
    const thread = (conversationId: string) => invalidate(messageThreadKeyPrefix(conversationId));
    const refreshEverything = () => {
      lists();
      requests();
      void queryClient.invalidateQueries({
        predicate: (query) => isMessageThreadKey(query.queryKey),
      });
    };
    const parseConversationId = (event: MessageEvent<string>): string | null => {
      try {
        return conversationEventSchema.parse(JSON.parse(event.data)).conversationId;
      } catch {
        return null;
      }
    };

    const connect = () => {
      const current = new EventSource("/events/messages");
      source = current;
      current.onopen = () => {
        attempt = 0;
        refreshEverything();
      };
      current.onerror = () => {
        // The browser retries network drops itself (readyState CONNECTING).
        // An HTTP error status closes the source for good: replace it.
        if (disposed || current.readyState !== EventSource.CLOSED) return;
        current.close();
        // Between half and all of the delay, so clients refused together do
        // not all come back together. When a stream merely drops, the browser
        // follows the hub's own randomised `retry:` instead.
        const delay =
          Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** attempt) * (0.5 + Math.random() / 2);
        attempt += 1;
        if (attempt === REPORT_AFTER_FAILURES) {
          reportClientError({ level: "warn", area: "messages", action: "sse_closed", attempt });
        }
        retry = setTimeout(connect, delay);
      };

      current.addEventListener("revoked", (event: MessageEvent<string>) => {
        const conversationId = parseConversationId(event);
        // Ignore malformed transport frames; reconnect/focus still reconciles.
        if (conversationId === null) return;
        clearGroupDraft(conversationId);
        void queryClient.resetQueries({
          queryKey: messageThreadKeyPrefix(conversationId),
        });
        refreshEverything();
      });
      // The hub names every frame (`event: message|read|conversation|unread`).
      // Payloads are ids, never patchable state; an unreadable one falls back
      // to refreshing everything.
      for (const kind of ["message", "conversation"] as const) {
        current.addEventListener(kind, (event: MessageEvent<string>) => {
          const conversationId = parseConversationId(event);
          if (conversationId === null) {
            refreshEverything();
            return;
          }
          lists();
          requests();
          thread(conversationId);
        });
      }
      current.addEventListener("read", (event: MessageEvent<string>) => {
        if (parseConversationId(event) === null) refreshEverything();
        else lists();
      });
      current.addEventListener("unread", lists);
    };

    connect();
    return () => {
      disposed = true;
      clearTimeout(retry);
      source?.close();
    };
  }, [ready, queryClient]);
}
