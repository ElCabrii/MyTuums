import type { ComponentProps } from "react";
import { XIcon } from "lucide-react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
// A relative path, because lint refuses this DialogContent by its usual one.
import { DialogClose, DialogContent as BaseDialogContent } from "./ui/dialog";
import { m } from "@/paraglide/messages.js";

/**
 * The app's dialog panel. `components/ui/dialog.tsx` is generator-owned and
 * names its close button "Close" in every language, so this draws the same
 * button with a translated name. Import this one, never the generated one.
 */
export function DialogContent({
  children,
  showCloseButton = true,
  closeClassName,
  ...props
}: ComponentProps<typeof BaseDialogContent> & { closeClassName?: string }) {
  return (
    <BaseDialogContent {...props} showCloseButton={false}>
      {children}
      {showCloseButton && (
        <DialogClose
          render={
            <Button
              variant="ghost"
              className={cn("absolute top-4 right-4", closeClassName)}
              size="icon-sm"
            />
          }
        >
          <XIcon />
          <span className="sr-only">{m.common_close()}</span>
        </DialogClose>
      )}
    </BaseDialogContent>
  );
}
