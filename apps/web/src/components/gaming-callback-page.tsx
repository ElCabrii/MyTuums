import { useLayoutEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { Gamepad2, Loader2, TriangleAlert } from "lucide-react";
import { completeGamingLinkAtom } from "@/atoms/gaming";
import { viewerHandleAtom } from "@/atoms/session";
import { LoadingStatus } from "@/components/loading-status";
import { PageCard } from "@/components/page-card";
import { Button, buttonVariants } from "@/components/ui/button";
import { localizeGamingError } from "@/lib/gaming-error";
import { PROVIDER_NAMES, type LinkableProvider } from "@/lib/gaming-providers";
import { m } from "@/paraglide/messages.js";
import { cn } from "cn";

const hasCode = ([name, value]: [string, string]) => name === "code" && value !== "";

/** Whether one pair of the return address says that the person did sign in. */
const CONFIRMATIONS = {
  steam: ([name, value]) => name === "openid.mode" && value === "id_res",
  riot: hasCode,
  chesscom: hasCode,
} satisfies Record<LinkableProvider, (entry: [string, string]) => boolean>;

/**
 * The return address as raw pairs: the server refuses a repeated field, so none
 * may be merged here. Null when the provider did not confirm a sign-in (it was
 * cancelled) or the page was opened without one.
 */
function readReturn(provider: LinkableProvider) {
  const entries = [...new URLSearchParams(window.location.search)];
  const state = entries.find(([name]) => name === "state")?.[1];
  return state && entries.some(CONFIRMATIONS[provider]) ? { state, entries } : null;
}

/**
 * Finishes a sign-in at Steam, Riot or Chess.com, but only once the person confirms which
 * MyTuums account gets it: a link opened by someone else, or a session planted by a
 * sibling subdomain, would otherwise attach the gaming account silently.
 */
export function GamingCallbackPage({ provider: id }: { provider: LinkableProvider }) {
  const provider = PROVIDER_NAMES[id];
  const [signIn] = useState(() => readReturn(id));
  const handle = useAtomValue(viewerHandleAtom);
  const completion = useAtomValue(completeGamingLinkAtom);
  const navigate = useNavigate();

  // The proof is now in memory only: out of the address bar, history and any later `Referer`.
  // Not before someone is signed in: the sign-in gate still has to read the whole address.
  const signedIn = Boolean(handle);
  useLayoutEffect(() => {
    if (!signedIn) return;
    window.history.replaceState(null, "", window.location.pathname);
  }, [signedIn]);

  const leave = () => void navigate({ to: "/settings/account", replace: true });

  // An attempt is spent by its first completion, so a refusal offers no retry.
  const failure = !signIn
    ? m.gaming_callback_incomplete({ provider })
    : completion.isError
      ? localizeGamingError(completion.error, id, m.gaming_callback_error())
      : null;

  if (!signIn || failure !== null) {
    return (
      <div className="mx-auto w-full max-w-md px-4 py-10">
        <PageCard className="space-y-4 text-center">
          <TriangleAlert className="text-destructive mx-auto h-10 w-10" aria-hidden="true" />
          <h1 className="text-xl font-bold tracking-tight">
            {m.gaming_callback_failed_title({ provider })}
          </h1>
          <p role="alert" className="text-muted-foreground text-sm">
            {failure}
          </p>
          <Link
            to="/settings/account"
            replace
            className={cn(buttonVariants(), "w-full justify-center rounded-full")}
          >
            {m.gaming_callback_back()}
          </Link>
        </PageCard>
      </div>
    );
  }

  // No handle yet: the session is still loading, and nobody can be named.
  if (!handle) {
    return <LoadingStatus className="my-16" />;
  }

  return (
    <div className="mx-auto w-full max-w-md px-4 py-10">
      <PageCard className="space-y-6">
        <div className="space-y-3 text-center">
          <Gamepad2 className="text-primary mx-auto h-10 w-10" aria-hidden="true" />
          <h1 className="text-xl font-bold tracking-tight [overflow-wrap:anywhere]">
            {m.gaming_callback_title({ provider, handle })}
          </h1>
          <p className="text-muted-foreground text-sm">{m.gaming_callback_body()}</p>
        </div>
        <div className="flex gap-3">
          <Button
            variant="outline"
            className="flex-1 rounded-full"
            disabled={completion.isPending}
            onClick={leave}
          >
            {m.common_cancel()}
          </Button>
          <Button
            className="flex-1 gap-2 rounded-full"
            disabled={completion.isPending || completion.isSuccess}
            onClick={() => completion.mutate(signIn, { onSuccess: leave })}
          >
            {completion.isPending && (
              <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
            )}
            {m.gaming_callback_confirm()}
          </Button>
        </div>
      </PageCard>
    </div>
  );
}
