import type { ComponentProps } from "react";
import { DialogContent } from "@/components/dialog-content";
import { cn } from "cn";

/**
 * Application dialogs own their scrolling and gutters, including long content.
 * Only what follows the title scrolls: the close button sits outside the
 * scroller and the header sticks to its top. On a very short screen (a page
 * zoomed to 400%) a fixed header would leave no room, so there it scrolls too.
 */
export function ResponsiveDialogContent({
  className,
  children,
  ...props
}: ComponentProps<typeof DialogContent>) {
  return (
    <DialogContent
      {...props}
      className={cn(
        "flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] min-w-0 flex-col p-0",
        className,
      )}
    >
      {/* `isolate` keeps the header's z-index under the close button. */}
      <div className="*:data-[slot=dialog-header]:bg-popover isolate flex min-h-0 flex-col gap-6 overflow-y-auto overscroll-contain rounded-[inherit] p-6 *:shrink-0 *:data-[slot=dialog-header]:-top-6 *:data-[slot=dialog-header]:z-10 *:data-[slot=dialog-header]:-mx-6 *:data-[slot=dialog-header]:-mt-6 *:data-[slot=dialog-header]:-mb-4 *:data-[slot=dialog-header]:pt-6 *:data-[slot=dialog-header]:pr-14 *:data-[slot=dialog-header]:pb-4 *:data-[slot=dialog-header]:pl-6 [@media(min-height:30rem)]:scroll-pt-36 [@media(min-height:30rem)]:*:data-[slot=dialog-header]:sticky">
        {children}
      </div>
    </DialogContent>
  );
}
