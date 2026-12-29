import { createAuthClient } from "better-auth/client";
import { oneTapClient } from "better-auth/client/plugins";
import { shouldOfferOneTap } from "@/lib/auth-client";
import { reportClientError } from "@/lib/monitoring";
import { isReturningVisitor } from "@/lib/returning-visitor";
import { postSignInDestination } from "@/lib/redirect";

/**
 * Google One Tap, on its own auth client.
 *
 * ## Why it isn't on the main client
 *
 * Up to better-auth 1.6 the plugin's types did not satisfy
 * `BetterAuthClientPlugin`, and casting it on the main client erased that
 * client's inferred surface. 1.7.30 fixed the types: the plugin can move to
 * `lib/auth-client.ts` and this second client can go, whenever One Tap itself
 * is next worked on.
 *
 * ## Why a second client is safe here
 *
 * Both clients talk to the same origin and therefore the same session cookie,
 * and this one's session store is never subscribed to — so it issues no
 * `/get-session` of its own. One Tap's success path is a hard navigation to
 * `callbackURL`, which reloads the document and lets the main client read the
 * new session the ordinary way. Nothing has to be synchronised between them.
 */
const oneTapAuthClient = createAuthClient({
  plugins: [
    oneTapClient({
      clientId: import.meta.env.VITE_GOOGLE_CLIENT_ID ?? "",
      // Google re-prompts on every dismissal by default, which turns "not
      // right now" into a prompt that reappears on each page. Two attempts is
      // enough to survive a mis-click without becoming an argument.
      promptOptions: { maxAttempts: 2 },
    }),
  ],
});

/** Module-scope so the guard survives re-renders and effect re-runs. */
let oneTapPrompted = false;

/**
 * Shows the One Tap prompt, if this deployment configured Google.
 *
 * Silent until the person picks an account: One Tap is an accelerator sitting
 * above a sign-in form that already works. A blocked prompt, a
 * third-party-cookie restriction or a dismissal should leave the page exactly
 * as it was, not raise an error about a thing the person never asked for.
 *
 * Once they picked one they did ask, so `onRefused` hears about a sign-in that
 * failed: with the server's reason, or an empty one when no answer came.
 */
export function promptOneTap(onRefused: (reason: string) => void): void {
  if (!shouldOfferOneTap) return;

  // The session store can notify twice in quick succession when the first
  // `/get-session` lands, so `useOneTap`'s effect would otherwise call this
  // twice — two GSI prompts, two console errors, and Google's own "request
  // already in progress" warning. Once per document load is what the module
  // comment in `use-one-tap.ts` always claimed but never enforced.
  if (oneTapPrompted) return;

  // One Tap is a returning-user accelerator (and Google's abuse policy
  // discourages prompting first-time visitors). Skipping it for a brand-new
  // device also means the 90 KB GSI script never loads and its FedCM call
  // never logs "Not signed in with the identity provider" for them — the
  // `errors-in-console` audit failure. The flag is stamped the moment a
  // session first appears (`atoms/session.ts`); the Google button below
  // remains for everyone.
  if (!isReturningVisitor()) return;

  oneTapPrompted = true;

  // Same `?redirect=` param `signInWithProviderAtom` reads — One Tap's
  // success is a hard navigation to this URL, so the destination the signed-in
  // gate recorded survives a One Tap sign-in too.
  const destination = postSignInDestination();

  void oneTapAuthClient
    .oneTap(
      { callbackURL: destination ?? "/" },
      {
        // The plugin's only request carries the picked account, so a failure here is
        // a lost sign-in. The promise below cannot tell: Google may announce
        // `credential_returned` first, and the plugin resolves it on that.
        customFetchImpl: async (...request: Parameters<typeof fetch>) => {
          try {
            return await fetch(...request);
          } catch (cause) {
            onRefused("");
            throw cause;
          }
        },
        // Most refusals are a bare message ("account not linked"), with no code.
        onError: ({ error }: { error: { status: number; code?: string; message?: string } }) =>
          onRefused(
            error.status === 429 ? "too_many_requests" : (error.code ?? error.message ?? ""),
          ),
      },
    )
    .catch((cause: unknown) => {
      // A dismissal resolves. A warning only: a content blocker stops the script too.
      reportClientError({ level: "warn", area: "auth", action: "one_tap_failed", error: cause });
    });
}
