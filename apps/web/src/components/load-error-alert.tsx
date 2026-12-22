import { AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { m } from "@/paraglide/messages.js";

/** A failed load with its retry: alone when nothing loaded, or beside data that stays. */
export function LoadErrorAlert({
  message,
  onRetry,
  retrying = false,
  className,
}: {
  message: string;
  onRetry: () => void;
  retrying?: boolean;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "border-destructive/20 bg-destructive/10 text-destructive flex items-start gap-3 rounded-xl border p-4 text-sm",
        className,
      )}
    >
      <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" />
      <div className="space-y-2">
        <p>{message}</p>
        <Button variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
          {m.common_try_again()}
        </Button>
      </div>
    </div>
  );
}
