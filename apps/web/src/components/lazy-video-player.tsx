import { lazy, Suspense, type ComponentProps } from "react";
import { LazyErrorBoundary } from "@/components/lazy-error-boundary";
import type { VideoPlayer as VideoPlayerType } from "@/components/video-player";

const VideoPlayer = lazy(() =>
  import("@/components/video-player").then((mod) => ({ default: mod.VideoPlayer })),
);

/** Holds the player's final size, so its arrival moves nothing below it. */
export function LazyVideoPlayer({ attachment }: ComponentProps<typeof VideoPlayerType>) {
  if (!attachment.video) return null;
  return (
    <LazyErrorBoundary>
      <Suspense
        fallback={
          <div className="border-border @container mb-3 overflow-hidden rounded-lg border">
            <img
              src={attachment.video.posterUrl}
              alt=""
              width={attachment.width}
              height={attachment.height}
              className="block max-h-[32rem] w-full bg-black object-contain"
            />
            {/* The control bar: three rows, two, then one as the column widens. */}
            <div className="h-38 @min-[242px]:h-29 @min-[450px]:h-20" />
          </div>
        }
      >
        <VideoPlayer attachment={attachment} />
      </Suspense>
    </LazyErrorBoundary>
  );
}
