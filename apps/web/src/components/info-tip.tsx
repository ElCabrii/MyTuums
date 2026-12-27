import { Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTrigger,
} from "@/components/ui/popover";

/** A tooltip that a tap and the keyboard open too, which a real one refuses to do. */
export function InfoTip({ label, children }: { label: string; children: string }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={200}
        render={<Button type="button" variant="ghost" size="icon-xs" />}
        aria-label={label}
      >
        <Info className="text-muted-foreground" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent side="top" className="p-3" aria-label={label}>
        <PopoverDescription>{children}</PopoverDescription>
      </PopoverContent>
    </Popover>
  );
}
