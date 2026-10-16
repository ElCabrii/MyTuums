import { Link } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { Loader2, Trash2 } from "lucide-react";
import { requestAccountDeletionAtom } from "@/atoms/account-deletion";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/settings/section";
import { getLocale } from "@/paraglide/runtime.js";
import { m } from "@/paraglide/messages.js";

/**
 * Self-serve account deletion's starting point (App Store 5.1.1(v), Google
 * Play). Nothing is deleted here: the server emails a one-hour link to the
 * confirmation page, or — for an account whose address cannot receive mail —
 * allows confirming right away only after a fresh sign-in.
 */
export function DeleteAccountSection() {
  const request = useAtomValue(requestAccountDeletionAtom);
  const method = request.data?.method;

  return (
    <Section
      title={m.settings_delete_title()}
      description={m.settings_delete_description()}
      icon={<Trash2 className="h-5 w-5" />}
    >
      {method === "email" ? (
        <p role="status" className="text-sm">
          {m.settings_delete_email_sent()}
        </p>
      ) : method === "confirm" ? (
        <Button
          variant="destructive"
          size="sm"
          className="rounded-full"
          nativeButton={false}
          render={<Link to="/delete-account" />}
        >
          {m.settings_delete_continue()}
        </Button>
      ) : method === "reauthenticate" ? (
        <p role="status" className="text-sm">
          {m.settings_delete_reauthenticate()}
        </p>
      ) : (
        <div className="space-y-2">
          <Button
            variant="destructive"
            size="sm"
            className="shrink-0 gap-2 rounded-full"
            disabled={request.isPending}
            onClick={() => request.mutate({ locale: getLocale() === "fr" ? "fr" : "en" })}
          >
            {request.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
            ) : (
              <Trash2 className="h-4 w-4" />
            )}
            <span>{m.settings_delete_start()}</span>
          </Button>
          {request.isError && (
            <p role="alert" className="text-destructive text-xs">
              {m.common_something_went_wrong()}
            </p>
          )}
        </div>
      )}
    </Section>
  );
}
