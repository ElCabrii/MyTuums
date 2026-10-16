import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { DeleteAccountPage } from "@/components/delete-account-page";
import { pageHead } from "@/lib/document-head";
import { m } from "@/paraglide/messages.js";

/** Self-serve deletion's confirmation; `token` arrives from the emailed link. */
export const Route = createFileRoute("/delete-account")({
  head: () =>
    pageHead(m.delete_account_title(), m.delete_account_document_description(), "/delete-account"),
  component: DeleteAccountPage,
  validateSearch: (search) => deleteSearchSchema.parse(search),
});

const deleteSearchSchema = z.object({
  token: z.string().max(128).optional().catch(undefined),
});
