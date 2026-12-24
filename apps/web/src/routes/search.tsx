import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod/mini";
import { SearchPage } from "@/components/search-page";
import { pageHead } from "@/lib/document-head";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/search")({
  head: () => pageHead(m.search_input_aria(), m.search_document_description(), "/search"),
  component: SearchPage,
  /**
   * `q` arrives from *outside* — the header's search box navigates here with
   * whatever was typed into it. The router reads every query value as text
   * (`lib/search-params.ts`), so `?q=2077` searches for "2077" and `?q=true`
   * for "true". The query is trimmed, and an empty one renders the page's
   * "type something" prompt.
   */
  validateSearch: (search) => {
    const parsed = searchPageSchema.parse(search);
    return parsed.q ? { q: parsed.q } : {};
  },
});

const searchPageSchema = z.object({ q: z.optional(z.string().check(z.trim())) });
