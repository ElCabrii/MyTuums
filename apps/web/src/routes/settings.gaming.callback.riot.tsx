import { createFileRoute } from "@tanstack/react-router";
import { GamingCallbackPage } from "@/components/gaming-callback-page";
import { pageHead } from "@/lib/document-head";
import { PROVIDER_NAMES } from "@/lib/gaming-providers";
import { m } from "@/paraglide/messages.js";

/** Where Riot returns the browser; the API builds this address (`gaming-accounts.ts`). */
export const Route = createFileRoute("/settings/gaming/callback/riot")({
  head: () =>
    pageHead(
      m.settings_gaming_link_title({ provider: PROVIDER_NAMES.riot }),
      m.gaming_callback_document_description({ provider: PROVIDER_NAMES.riot }),
      "/settings/gaming/callback/riot",
    ),
  component: () => <GamingCallbackPage provider="riot" />,
});
