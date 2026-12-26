import { Skeleton } from "@/components/ui/skeleton";

/** Matches that are loading, each as tall as a loaded one. */
export function MatchesSkeleton() {
  return (
    <div aria-hidden className="space-y-2">
      {[0, 1, 2, 3, 4].map((row) => (
        <Skeleton key={row} className="h-[5.25rem] rounded-lg motion-reduce:animate-none" />
      ))}
    </div>
  );
}
