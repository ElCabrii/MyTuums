import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod/mini";
import { ProfileLayout } from "@/components/profile-layout";
import { pageHead } from "@/lib/document-head";

/** The profile layout route — the persistent banner/avatar/follow chrome every `/@{$username}` page renders inside. */
export const Route = createFileRoute("/@{$username}")({
  head: ({ params }) =>
    pageHead(`@${params.username}`, undefined, `/@${encodeURIComponent(params.username)}`),
  component: ProfileLayout,
  /**
   * The gaming account whose Steam library, Riot matches or Chess.com ratings are open, so
   * that Back returns to them, with the tab and the game of the matches.
   */
  validateSearch: z.object({
    library: z.catch(z.optional(z.string()), undefined),
    matches: z.catch(z.optional(z.string()), undefined),
    ratings: z.catch(z.optional(z.string()), undefined),
    matchesTab: z.catch(z.optional(z.literal("shared")), undefined),
    matchesGame: z.catch(z.optional(z.enum(["lol", "tft"])), undefined),
  }),
});
