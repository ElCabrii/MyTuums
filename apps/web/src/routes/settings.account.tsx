import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod/mini";
import { AccountSettingsPage } from "@/components/account-settings-page";
import { SETTINGS_TABS } from "@/lib/settings-tabs";
import { m } from "@/paraglide/messages.js";
import { pageHead } from "@/lib/document-head";

export const Route = createFileRoute("/settings/account")({
  head: () => pageHead(m.settings_title(), m.settings_document_description(), "/settings/account"),
  component: AccountSettingsPage,
  /**
   * `?tab=` picks the settings tab, so a redirect (sign in again) can return
   * to the one the person was on. It can arrive from outside; anything that is
   * not a tab reads as no tab, which is Account.
   *
   * `?error=` is BetterAuth's `errorCallbackURL` hand-back when linking a
   * provider is refused or cancelled (`linkProviderAtom`). Like `/login`'s, it
   * is text from outside that only picks a localized message.
   */
  validateSearch: (search) => settingsSearchSchema.parse(search),
});

const settingsSearchSchema = z.object({
  tab: z.catch(z.optional(z.enum(SETTINGS_TABS)), undefined),
  error: z.optional(z.string()),
});
