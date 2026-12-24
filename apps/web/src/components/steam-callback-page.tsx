import { useLayoutEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { Gamepad2, Loader2, TriangleAlert } from "lucide-react";
import { completeGamingLinkAtom } from "@/atoms/gaming";
import { viewerHandleAtom } from "@/atoms/session";
import { PageCard } from "@/components/page-card";
import { Button, buttonVariants } from "@/components/ui/button";
import { localizeGamingError } from "@/lib/gaming-error";
import { m } from "@/paraglide/messages.js";
import { cn } from "cn";

/**
 * The return address as raw pairs: the server refuses a repeated field, so none
 * may be merged here. Null when Steam did not confirm a sign-in (it was
 * cancelled) or the page was opened without one.
 */
function readSteamReturn() {
  const entries = [...new URLSearchParams(window.location.search)];
  const state = entries.find(([name]) => name === "state")?.[1];
  const confirmed = entries.some(([name, value]) => name === "openid.mode" && value === "id_res");
  return state && confirmed ? { state, entries } : null;
}

/**
 * Finishes a Steam sign-in, but only once the person confirms which MyTuums
 * account gets it: a link opened by someone else, or a session planted by a
 * sibling subdomain, would otherwise attach the Steam account silently.
 */
export function SteamCallbackPage() {
  const [steamReturn] = useState(readSteamReturn);
  const handle = useAtomValue(viewerHandleAtom);
  const completion = useAtomValue(completeGamingLinkAtom);
  const navigate = useNavigate();

  // The proof is now in memory only: out of the address bar, history and any later `Referer`.
  useLayoutEffect(() => {
    window.history.replaceState(null, "", window.location.pathname);
  }, []);

  const leave = () => void navigate({ to: "/settings/account", replace: true });

  // An attempt is spent by its first completion, so a refusal offers no retry.
  const failure = !steamReturn
    ? m.gaming_callback_incomplete()
    : completion.isError
      ? localizeGamingError(completion.error, m.gaming_callback_error())
      : null;

  if (!steamReturn || failure !== null) {
    return (
      <div className="mx-auto w-full max-w-md px-4 py-10">
        <PageCard className="space-y-4 text-center">
          <TriangleAlert className="text-destructive mx-auto h-10 w-10" aria-hidden="true" />
          <h1 className="text-xl font-bold tracking-tight">{m.gaming_callback_failed_title()}</h1>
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
    return (
      <Loader2 className="text-primary dark:text-link mx-auto my-16 h-6 w-6 animate-spin motion-reduce:animate-none" />
    );
  }

  return (
    <div className="mx-auto w-full max-w-md px-4 py-10">
      <PageCard className="space-y-6">
        <div className="space-y-3 text-center">
          <Gamepad2 className="text-primary mx-auto h-10 w-10" aria-hidden="true" />
          <h1 className="text-xl font-bold tracking-tight [overflow-wrap:anywhere]">
            {m.gaming_callback_title({ handle })}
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
            onClick={() => completion.mutate(steamReturn, { onSuccess: leave })}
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
