import { createFileRoute } from "@tanstack/react-router";
import { HomePage } from "@/components/home-page";
import { pageHead } from "@/lib/document-head";
import { isReturningVisitor } from "@/lib/returning-visitor";
import { store } from "@/lib/store";
import { m } from "@/paraglide/messages.js";

/** The home feed route (`/`) — renders `HomePage`. */
export const Route = createFileRoute("/")({
  head: () => pageHead(m.feed_title(), m.feed_document_description()),
  // Pointing at a link to Home fetches its code, not the feed.
  loader: ({ preload }) => {
    if (!preload && isReturningVisitor()) void startFeed().catch(() => undefined);
  },
  component: HomePage,
});

/** Asks for the feed beside the page's code, not after it. */
async function startFeed() {
  const { homeFeedAtom } = await import("@/atoms/post-feed");
  // Held, not prefetched: the page then reads this request instead of sending its own.
  const stop = store.sub(homeFeedAtom, () => undefined);
  setTimeout(stop, 10_000);
}
