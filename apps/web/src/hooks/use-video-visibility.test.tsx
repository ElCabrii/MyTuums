import { useRef } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { expect, it, vi } from "vitest";
import { activeVideoAtom } from "@/atoms/video-playback";
import { useVideoVisibility } from "@/hooks/use-video-visibility";

type Observed = { isIntersecting: boolean; intersectionRatio: number }[];
const scrollTo = new Map<Element, (entries: Observed) => void>();
vi.stubGlobal(
  "IntersectionObserver",
  class {
    constructor(private readonly report: (entries: Observed) => void) {}
    observe(element: Element) {
      scrollTo.set(element, this.report);
    }
    disconnect() {}
  },
);

function Player({ id }: { id: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useVideoVisibility({ ref, id });
  return (
    <div ref={ref} role="group" aria-label={id}>
      <video data-id={id} />
    </div>
  );
}

function show(id: string, ratio: number) {
  act(() => {
    scrollTo.get(screen.getByRole("group", { name: id }))?.([
      { isIntersecting: ratio > 0, intersectionRatio: ratio },
    ]);
  });
}

it("keeps a floating (picture-in-picture) video playing when the page scrolls on or is hidden", () => {
  const store = createStore();
  store.sub(activeVideoAtom, () => {});
  render(
    <Provider store={store}>
      <Player id="floating" />
      <Player id="next" />
    </Provider>,
  );
  const video = screen.getByRole("group", { name: "floating" }).firstElementChild!;
  show("floating", 1);
  expect(store.get(activeVideoAtom)).toBe("floating");

  Object.defineProperty(document, "pictureInPictureElement", { configurable: true, value: video });
  fireEvent(video, new Event("enterpictureinpicture", { bubbles: true }));
  show("floating", 0);
  show("next", 1);
  expect(store.get(activeVideoAtom)).toBe("floating");
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(store.get(activeVideoAtom)).toBe("floating");

  // Back in the page, the viewport decides again.
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  Object.defineProperty(document, "pictureInPictureElement", { configurable: true, value: null });
  fireEvent(video, new Event("leavepictureinpicture", { bubbles: true }));
  fireEvent(document, new Event("visibilitychange"));
  expect(store.get(activeVideoAtom)).toBe("next");
});
