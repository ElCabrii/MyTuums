import { createFileRoute } from "@tanstack/react-router";
import { AppealPage } from "@/components/moderation/appeal-page";
import { pageHead } from "@/lib/document-head";
import { m } from "@/paraglide/messages.js";
import * as z from "zod/mini";

export const Route = createFileRoute("/appeal")({
  head: () => pageHead(m.appeal_title(), m.appeal_document_description(), "/appeal"),
  component: AppealPage,
  /**
   * `token` and `postId` arrive from *outside* — the moderation email and the
   * removed-post stub link. The router reads every query value as text
   * (`lib/search-params.ts`), so each reaches the page exactly as the link
   * wrote it, a long all-digit token included, and only the server decides
   * what it grants. With neither present the page renders its "missing
   * identifier" card.
   */
  validateSearch: (search) => appealSearchSchema.parse(search),
});

/** The two identifiers the appeal page accepts from its URL, both optional. */
const appealSearchSchema = z.object({
  token: z.optional(z.string()),
  postId: z.optional(z.string()),
});
