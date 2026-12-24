import { Skeleton } from "@/components/ui/skeleton";

/**
 * Ten placeholder cards that mirror the directory's cover grid (cover +
 * name + year) while the listing loads.
 *
 * `aria-hidden`: it paints structure, not information.
 */
export function GamesSkeleton() {
  return (
    <div
      aria-hidden
      className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
    >
      {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((card) => (
        <div key={card}>
          <Skeleton className="aspect-[2/3] w-full rounded-lg motion-reduce:animate-none" />
          <Skeleton className="mt-1.5 h-4 w-3/4 motion-reduce:animate-none" />
          <Skeleton className="mt-1 h-3 w-1/4 motion-reduce:animate-none" />
        </div>
      ))}
    </div>
  );
}
