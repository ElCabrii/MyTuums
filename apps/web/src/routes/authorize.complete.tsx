import { createFileRoute } from "@tanstack/react-router";
import { AuthorizeCompletePage } from "@/components/authorize-page";
import { pageHead } from "@/lib/document-head";
import { m } from "@/paraglide/messages.js";

/** Where a browser lands when no installed app captured the sign-in callback. */
export const Route = createFileRoute("/authorize/complete")({
  head: () =>
    pageHead(
      m.app_authorize_complete_title(),
      m.app_authorize_complete_document_description(),
      "/authorize/complete",
    ),
  component: AuthorizeCompletePage,
});
