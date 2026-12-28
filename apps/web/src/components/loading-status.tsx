import { Loader2 } from "lucide-react";
import { m } from "@/paraglide/messages.js";
import { cn } from "cn";

/** The centred spinner of a page or list that is still loading, with a name for screen readers. */
export function LoadingStatus({ className }: { className?: string }) {
  return (
    <div role="status" className={cn("flex justify-center", className)}>
      <Loader2
        aria-hidden="true"
        className="text-primary dark:text-link h-6 w-6 animate-spin motion-reduce:animate-none"
      />
      <span className="sr-only">{m.messages_loading()}</span>
    </div>
  );
}
