import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { SearchPage } from "@/components/search-page";
import { pageHead } from "@/lib/document-head";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/search")({
  head: () => pageHead(m.search_input_aria(), m.search_document_description(), "/search"),
  component: SearchPage,
  /**
   * `q` arrives from *outside* — the header's search box navigates here with
   * whatever was typed into it — so it is narrowed to a string rather than
   * trusted: a number or boolean the router parsed out of the URL (`?q=2077`)
   * is read as its text, anything else that isn't a string is dropped, and the
   * page renders its "type something" prompt instead of erroring the route.
   */
  validateSearch: (search) => {
    const parsed = searchPageSchema.parse(search);
    return parsed.q ? { q: parsed.q } : {};
  },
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

export const searchPageSchema = z.object({ q: freeText });
