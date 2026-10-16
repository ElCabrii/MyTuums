import { getRouteApi, Link } from "@tanstack/react-router";
import { ORPCError } from "@orpc/client";
import { useAtomValue } from "jotai";
import { AlertTriangle, Loader2 } from "lucide-react";
import { z } from "zod";
import { confirmAccountDeletionAtom } from "@/atoms/account-deletion";
import { PageCard } from "@/components/page-card";
import { Button } from "@/components/ui/button";
import { useSignOut } from "@/hooks/use-sign-out";
import { m } from "@/paraglide/messages.js";

const routeApi = getRouteApi("/delete-account");
const reason = z.object({ code: z.string() });

/** The localized message for a refused confirmation, by its stable code. */
function refusalMessage(error: Error): string {
  const code = error instanceof ORPCError ? reason.safeParse(error.data).data?.code : undefined;
  if (code === "INVALID_DELETION_TOKEN") return m.delete_account_invalid_link();
  if (code === "REAUTHENTICATION_REQUIRED") return m.settings_delete_reauthenticate();
  return m.common_something_went_wrong();
}

/**
 * States plainly what deletion removes and what it keeps, then deletes on an
 * explicit press. Reached from the emailed link (`?token=`) or, for an account
 * without a deliverable email, from Settings right after a fresh sign-in.
 */
export function DeleteAccountPage() {
  const { token } = routeApi.useSearch();
  const confirm = useAtomValue(confirmAccountDeletionAtom);
  const signOut = useSignOut();

  return (
    <div className="mx-auto flex w-full max-w-lg flex-col gap-6 px-4 py-10">
      <PageCard className="space-y-5">
        <AlertTriangle className="text-destructive mx-auto h-10 w-10" aria-hidden="true" />
        <h1 className="text-center text-xl font-bold tracking-tight">{m.delete_account_title()}</h1>
        <div className="space-y-2 text-sm">
          <p>{m.delete_account_removes()}</p>
          <p className="text-muted-foreground">{m.delete_account_keeps()}</p>
          <p className="font-medium">{m.delete_account_irreversible()}</p>
        </div>
        {confirm.isError && (
          <p role="alert" className="text-destructive text-sm">
            {refusalMessage(confirm.error)}
          </p>
        )}
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <Button
            variant="outline"
            className="rounded-full"
            nativeButton={false}
            render={<Link to="/settings/account" />}
          >
            {m.app_authorize_cancel()}
          </Button>
          <Button
            variant="destructive"
            className="gap-2 rounded-full"
            disabled={confirm.isPending || confirm.isSuccess}
            onClick={() =>
              confirm.mutate(token ? { token } : {}, { onSuccess: () => void signOut() })
            }
          >
            {confirm.isPending && (
              <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
            )}
            {m.delete_account_confirm()}
          </Button>
        </div>
      </PageCard>
    </div>
  );
}
