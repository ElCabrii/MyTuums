import { RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageCard } from "@/components/page-card";
import { useDocumentHead } from "@/hooks/use-document-head";
import { m } from "@/paraglide/messages.js";

/**
 * The router's `defaultErrorComponent`: what a render or loader error shows in
 * place of the page, inside the root layout. It deliberately ignores the error
 * itself — its message and stack are for the console, not for the person — and
 * offers one way out, a full reload.
 */
export function RouteErrorPage() {
  useDocumentHead(m.common_something_went_wrong());

  return (
    <div className="container mx-auto max-w-md px-4 py-16">
      <PageCard className="space-y-4 text-center">
        <h1 className="text-xl font-bold tracking-tight">{m.common_something_went_wrong()}</h1>
        <Button onClick={() => window.location.reload()} className="gap-1.5">
          <RotateCw className="h-4 w-4" />
          <span>{m.common_try_again()}</span>
        </Button>
      </PageCard>
    </div>
  );
}
