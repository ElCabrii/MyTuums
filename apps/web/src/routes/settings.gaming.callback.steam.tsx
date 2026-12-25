import { createFileRoute } from "@tanstack/react-router";
import { SteamCallbackPage } from "@/components/steam-callback-page";
import { pageHead } from "@/lib/document-head";
import { m } from "@/paraglide/messages.js";

/** Where Steam returns the browser; the API builds this address (`gaming-accounts.ts`). */
export const Route = createFileRoute("/settings/gaming/callback/steam")({
  head: () =>
    pageHead(
      m.settings_gaming_link_title(),
      m.gaming_callback_document_description(),
      "/settings/gaming/callback/steam",
    ),
  component: SteamCallbackPage,
});
