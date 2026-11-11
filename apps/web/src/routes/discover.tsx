import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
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
   * free-text from outside (a hashtag click navigates with `?game=slug`), so
   * a number or boolean the router parsed out of the URL (`?q=2077`) is read
   * as its text, and anything else that is not a string is dropped: the page
   * renders unfiltered instead of erroring the route.
   */
  validateSearch: (search) => discoverSearchSchema.parse(search),
});

/**
 * The router JSON-parses each query value, so `?q=2077` arrives as a number and
 * `?q=true` as a boolean. Those become their text; anything else that is not a
 * string (an object, an array, `null`) is dropped.
 */
const freeText = z
  .union([z.string(), z.number(), z.boolean()])
  .transform(String)
  .pipe(z.string().trim())
  .optional()
  .catch(undefined);

export const discoverSearchSchema = z.object({ q: freeText, game: freeText });
