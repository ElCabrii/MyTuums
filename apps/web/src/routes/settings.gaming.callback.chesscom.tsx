import { createFileRoute } from "@tanstack/react-router";
import { GamingCallbackPage } from "@/components/gaming-callback-page";
import { pageHead } from "@/lib/document-head";
import { PROVIDER_NAMES } from "@/lib/gaming-providers";
import { m } from "@/paraglide/messages.js";

/** Where Chess.com returns the browser; the API builds this address (`gaming-accounts.ts`). */
export const Route = createFileRoute("/settings/gaming/callback/chesscom")({
  head: () =>
    pageHead(
      m.settings_gaming_link_title({ provider: PROVIDER_NAMES.chesscom }),
      m.gaming_callback_document_description({ provider: PROVIDER_NAMES.chesscom }),
      "/settings/gaming/callback/chesscom",
    ),
  component: () => <GamingCallbackPage provider="chesscom" />,
});
