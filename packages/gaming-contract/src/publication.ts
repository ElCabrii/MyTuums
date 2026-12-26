import * as z from "zod";
import type { Environment } from "./rpc.js";

/** A ceiling, never a grant. "official-public" needs its own legal review before it exists here. */
export const publicProfileScopeSchema = z.enum(["sample", "opted-in"]);
export type PublicProfileScope = z.infer<typeof publicProfileScopeSchema>;

export type PublicationInput = {
  environment: Environment;
  scope: PublicProfileScope;
  page:
    | { kind: "sample" }
    /** A match page too, by its owner's profile. `profile` is null when no such account is stored. */
    | {
        kind: "profile";
        profile: { publicProfile: boolean; paused: boolean; optedOut: boolean } | null;
      };
};

export type PublicationReason =
  "not_production" | "opted_out" | "paused" | "sample" | "opted_in" | "not_public";

export type PublicationDecision = {
  status: 200 | 404;
  robots: "index, follow" | "noindex, nofollow";
  /** For Gaming's own use. A page or an RPC result that shows it leaks the opt-out. */
  reason: PublicationReason;
};

const hidden = (reason: PublicationReason): PublicationDecision => ({
  status: 404,
  robots: "noindex, nofollow",
  reason,
});
const unlisted = (reason: PublicationReason): PublicationDecision => ({
  status: 200,
  robots: "noindex, nofollow",
  reason,
});

/** The one gate for profile and sample pages. The first rule that matches wins. */
export function publicationDecision({
  environment,
  scope,
  page,
}: PublicationInput): PublicationDecision {
  if (page.kind === "sample") return unlisted("sample");
  const { profile } = page;
  if (profile?.optedOut) return hidden("opted_out");
  if (profile?.paused) return hidden("paused");
  if (scope !== "opted-in" || !profile?.publicProfile) return hidden("not_public");
  if (environment !== "production") return unlisted("not_production");
  return { status: 200, robots: "index, follow", reason: "opted_in" };
}
