import { useId, type ComponentProps, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "cn";
import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { rowAction } from "@/lib/row-action";
import { m } from "@/paraglide/messages.js";

/** One kind of linked account: a heading and the list it names. */
export function AccountGroup({
  title,
  notice,
  children,
}: {
  title: string;
  /**
   * A loading status or a failed load. Outside the list, which may hold nothing but its items,
   * and a direct child of the group, where `LoadErrorAlert` leaves the focus after a retry.
   */
  notice?: ReactNode;
  /** The items; left out when there is nothing to list. */
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="space-y-1">
      <h4 id={id} className="text-sm font-semibold">
        {title}
      </h4>
      {notice}
      {children && <ul aria-labelledby={id}>{children}</ul>}
    </div>
  );
}

/** What it is on the left, its one action on the right. `nameId` lets the action name its row. */
export function AccountRow({
  icon,
  name,
  nameId,
  detail,
  children,
}: {
  icon?: ReactNode;
  name: ReactNode;
  nameId: string;
  detail?: ReactNode;
  children: ReactNode;
}) {
  return (
    // The padding is what centers two lines, so the name stays put when the detail wraps.
    <div className="relative flex min-h-12 items-center gap-3 py-1.5">
      {icon}
      <div className="min-w-0 flex-1">
        <p id={nameId} className="text-sm [overflow-wrap:anywhere]">
          {name}
        </p>
        {detail && <div className="text-muted-foreground text-xs">{detail}</div>}
      </div>
      {children}
    </div>
  );
}

/** Opens an `UnlinkDialog`. The same for every account, whose row has the id `nameId`. */
export function UnlinkButton({
  nameId,
  className,
  ...props
}: { nameId: string } & Pick<ComponentProps<typeof Button>, "className" | "disabled" | "onClick">) {
  return (
    <Button
      {...rowAction(nameId, "unlink")}
      {...props}
      size="sm"
      variant="ghost"
      className={cn("text-destructive hover:text-destructive", className)}
    >
      {m.settings_linked_unlink()}
    </Button>
  );
}

/**
 * Asks before an unlink; what is lost differs between a sign-in and a gaming account.
 * After one, `isOpen` turns false once the account is off the page and not before, or the
 * focus would return to a button that is about to go.
 */
export function UnlinkDialog({
  name,
  body,
  error,
  isOpen,
  isPending,
  onClose,
  onConfirm,
  focusIds,
}: {
  name: string;
  body: string;
  error?: ReactNode;
  isOpen: boolean;
  isPending: boolean;
  onClose: () => void;
  onConfirm: () => void;
  /** Where the focus goes on closing: the first of these still on the page. */
  focusIds: string[];
}) {
  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <ResponsiveDialogContent
        className="max-w-md"
        finalFocus={() =>
          focusIds.map((id) => document.getElementById(id)).find((element) => element !== null) ??
          null
        }
      >
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">
            {m.settings_linked_unlink_title({ name })}
          </DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {error}
          <div className="flex gap-3">
            <Button variant="outline" className="flex-1" onClick={onClose}>
              {m.common_cancel()}
            </Button>
            <Button
              variant="destructive"
              className="flex-1"
              disabled={isPending}
              onClick={onConfirm}
            >
              {isPending && <Loader2 className="animate-spin motion-reduce:animate-none" />}
              {m.settings_linked_unlink()}
            </Button>
          </div>
        </div>
      </ResponsiveDialogContent>
    </Dialog>
  );
}
