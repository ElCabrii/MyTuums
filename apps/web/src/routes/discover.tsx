import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod/mini";
import { DiscoverPage } from "@/components/discover-page";
import { m } from "@/paraglide/messages.js";
import { pageHead } from "@/lib/document-head";

/** The Discover route — a valid target for the header/footer "Discover" links and the empty-following-feed CTA. */
export const Route = createFileRoute("/discover")({
  head: () => pageHead(m.nav_discover(), m.discover_document_description(), "/discover"),
  component: DiscoverPage,
  /**
   * Discover filters live in the URL so a filtered view is shareable and the
   * back button restores it — the same stance as the `/games` sort. Both are
   * free text from outside (a hashtag click navigates with `?game=slug`), and
   * the router reads every query value as text (`lib/search-params.ts`), so
   * `?game=2048` filters by the slug "2048". Both are trimmed.
   */
  validateSearch: (search) => discoverSearchSchema.parse(search),
});

const freeText = z.optional(z.string().check(z.trim()));

const discoverSearchSchema = z.object({ q: freeText, game: freeText });
