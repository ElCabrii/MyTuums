import { createFileRoute } from "@tanstack/react-router";
import { GamingCallbackPage } from "@/components/gaming-callback-page";
import { pageHead } from "@/lib/document-head";
import { PROVIDER_NAMES } from "@/lib/gaming-providers";
import { m } from "@/paraglide/messages.js";

/** Where FACEIT returns the browser; the API builds this address (`gaming-accounts.ts`). */
export const Route = createFileRoute("/settings/gaming/callback/faceit")({
  head: () =>
    pageHead(
      m.settings_gaming_link_title({ provider: PROVIDER_NAMES.faceit }),
      m.gaming_callback_document_description({ provider: PROVIDER_NAMES.faceit }),
      "/settings/gaming/callback/faceit",
    ),
  component: () => <GamingCallbackPage provider="faceit" />,
});
