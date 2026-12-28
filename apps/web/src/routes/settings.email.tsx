import { createFileRoute } from "@tanstack/react-router";
import { EmailConfirmPage } from "@/components/email-confirm-page";
import { pageHead } from "@/lib/document-head";
import { m } from "@/paraglide/messages.js";

/** Where the links of an email address change land (`packages/api/src/email-change.ts`). */
export const Route = createFileRoute("/settings/email")({
  head: () =>
    pageHead(m.auth_field_email(), m.email_confirm_document_description(), "/settings/email"),
  component: EmailConfirmPage,
});
