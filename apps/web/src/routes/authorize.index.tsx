import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { AuthorizePage } from "@/components/authorize-page";
import { pageHead } from "@/lib/document-head";
import { m } from "@/paraglide/messages.js";

/**
 * The app sign-in confirmation (the native client program). Its parameters
 * arrive from outside — an app opened this URL — so they are narrowed to
 * strings and validated again by the server before anything is shown.
 */
export const Route = createFileRoute("/authorize/")({
  head: () =>
    pageHead(m.app_authorize_title(), m.app_authorize_document_description(), "/authorize"),
  component: AuthorizePage,
  validateSearch: (search) => authorizeSearchSchema.parse(search),
});

const field = z.string().max(1024).optional().catch(undefined);
const authorizeSearchSchema = z.object({
  client_id: field,
  redirect_uri: field,
  code_challenge: field,
  code_challenge_method: field,
  state: field,
});
