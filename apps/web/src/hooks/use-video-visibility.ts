import { useEffect, type RefObject } from "react";
import { useSetAtom } from "jotai";
import { updateVideoVisibilityAtom } from "@/atoms/video-playback";

/** Feed players and local previews share the same viewport and tab visibility rules. */
export function useVideoVisibility({
  ref,
  id,
  autoplay = true,
}: {
  ref: RefObject<HTMLElement | null>;
  id: string;
  autoplay?: boolean;
}): void {
  const visibility = useSetAtom(updateVideoVisibilityAtom);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let ratio = 0;
    const update = () => {
      // In its own floating window a video is seen wherever the page is, so it
      // outranks (above 1) any video the page would autoplay.
      const isFloating = element.contains(document.pictureInPictureElement);
      visibility({ id, ratio: isFloating ? 2 : document.hidden ? 0 : ratio, autoplay });
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        ratio = entry?.intersectionRatio ?? 0;
        update();
      },
      { threshold: [0, 0.25, 0.5, 0.75, 1] },
    );
    observer.observe(element);
    document.addEventListener("visibilitychange", update);
    element.addEventListener("enterpictureinpicture", update);
    element.addEventListener("leavepictureinpicture", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
      element.removeEventListener("enterpictureinpicture", update);
      element.removeEventListener("leavepictureinpicture", update);
      visibility({ id, remove: true });
    };
  }, [autoplay, id, ref, visibility]);
}
