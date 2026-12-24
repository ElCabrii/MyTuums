import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { Minus, Plus } from "lucide-react";
import { IMAGE_LIMITS, type ImageKind } from "@my-tuums/api/constants";
import {
  calculateCropFrame,
  calculateCropRect,
  clampCrop,
  DEFAULT_CROP,
  minCropScale,
  type Crop,
  type ImageSize,
} from "@/lib/media";
import { Button } from "@/components/ui/button";
import { DialogContent } from "@/components/dialog-content";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "cn";
import { m } from "@/paraglide/messages.js";

/**
 * The crop/reposition editor for one image slot (issue #151).
 *
 * Shown after a file is picked and before the upload commits. The person drags
 * to pan, and pinches, scrolls or uses − and + to zoom, inside a frame of the
 * slot's exact aspect; on Apply the chosen `Crop` is handed back so the caller
 * can bake it into the display variant (`createDisplayVariant(file, kind, crop)`).
 * The original file is never touched here — the crop is a view, not a mutation.
 *
 * Neither slot zooms out past its default window: that window is the largest
 * aspect-true rectangle inside the source, already spanning its full width or
 * its full height (`minCropScale`). The crop frame stays fixed for both slots;
 * dragging and zooming move the source beneath it. A banner keeps the wider
 * source context visible around its centered 3:1 frame, while an avatar keeps
 * the compact circular viewport treatment.
 *
 * The image is decoded twice on purpose: `createImageBitmap` for the oriented
 * dimensions the math needs (the same primitive `lib/media.ts` uses, and the
 * one tests can stub), and an object URL for the `<img>` that actually shows
 * it. Every preview uses an aspect derived from decoded dimensions, so the
 * image and crop can be positioned in percentages without measuring layout.
 */

/** The most the editor will zoom in; beyond this a crop is a sub-pixel sliver. */
const MAX_CROP_SCALE = 8;

/** Zoom step: one wheel notch, key or button press, in or out. */
const ZOOM_STEP = 1.1;

/**
 * Quick taps must not zoom the page as well. And at its limit a button stays
 * focusable, so it is not `:disabled`: the ARIA state dims it.
 */
const ZOOM_BUTTON_CLASS =
  "touch-manipulation aria-disabled:pointer-events-none aria-disabled:opacity-50";

/** How far an arrow key moves the image, as a share of the crop frame. */
const PAN_STEP = 0.05;

/** The image follows the arrow, as it follows a drag, so the crop window goes the other way. */
const KEY_CHANGES = new Map<string, CropChange>([
  ["ArrowLeft", { x: PAN_STEP }],
  ["ArrowRight", { x: -PAN_STEP }],
  ["ArrowUp", { y: PAN_STEP }],
  ["ArrowDown", { y: -PAN_STEP }],
  ["+", { zoom: ZOOM_STEP }],
  ["=", { zoom: ZOOM_STEP }],
  ["-", { zoom: 1 / ZOOM_STEP }],
]);

/** A move, as a share of the crop window, and a zoom factor. */
interface CropChange {
  x?: number;
  y?: number;
  zoom?: number;
  /** What the zoom leaves in place, counted like the move but from the window's middle. */
  around?: Point;
}

interface Point {
  x: number;
  y: number;
}

/** Where one or two fingers hold the picture, and how far apart they are. */
function gripOf([a, b = a]: Point[]) {
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
    // One finger, or the mouse, is at no distance from itself: 1 never zooms.
    spread: Math.hypot(a.x - b.x, a.y - b.y) || 1,
  };
}

/** Leaves room for the dialog header and actions without shrinking the source preview arbitrarily. */
const BANNER_PREVIEW_MAX_HEIGHT_DVH = 55;

export function ImageCropDialog({
  kind,
  file,
  onApply,
  onCancel,
}: {
  kind: ImageKind;
  file: File;
  onApply: (crop: Crop) => void;
  onCancel: () => void;
}) {
  const [crop, setCrop] = useState<Crop>(DEFAULT_CROP);
  const [failed, setFailed] = useState(false);

  /**
   * The decoded source and its preview URL, resolved together.
   *
   * One piece of state rather than two because they are useless apart: the
   * `<img>` cannot be positioned without the dimensions, and the dimensions
   * have nothing to show without the URL. Setting them in one go also keeps
   * the URL's creation inside the effect that revokes it — allocating it in a
   * `useMemo` would be unsafe under StrictMode, which runs the calculation
   * twice in development and discards one result, leaking a URL that pins the
   * whole file until the page unloads.
   */
  const [source, setSource] = useState<{ dims: ImageSize; url: string } | null>(null);
  const dims = source?.dims ?? null;

  /**
   * The crop frame, held in state rather than a plain ref: the dialog's popup
   * is portalled, so the node does not exist when this component's first
   * effects run. A ref would leave the wheel listener below permanently
   * unattached; state re-runs the effect the moment the node mounts.
   */
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const frameRef = useCallback((node: HTMLDivElement | null) => setFrame(node), []);

  /** Banners show the source context; avatars use the exact encoded aspect. */
  const frameAspect = dims
    ? kind === "banner"
      ? dims.width / dims.height
      : (() => {
          const box = calculateCropFrame(dims, kind);
          return box.width / box.height;
        })()
    : IMAGE_LIMITS[kind].maxWidth / IMAGE_LIMITS[kind].maxHeight;
  /** The mouse or each finger on the frame: where the crop has followed it to, and where it is. */
  const pointersRef = useRef(new Map<number, { from: Point; to: Point }>());
  const animationFrameRef = useRef<number | null>(null);
  /**
   * The crop every writer sees, mirroring the state. The wheel listener below
   * outlives many renders, so the `crop` it closed over would be the one it
   * attached with. `applyChange` sets both, so the two can never disagree.
   */
  const cropRef = useRef(crop);

  const applyChange = useCallback(
    ({ x = 0, y = 0, zoom = 1, around = { x: 0, y: 0 } }: CropChange) => {
      if (!dims) return;
      const from = cropRef.current;
      const rect = calculateCropRect(dims, kind, from);
      // The zoom floor is the slot's default window (`minCropScale`) — below it
      // the window would leave the source.
      const scale = Math.min(Math.max(from.scale * zoom, minCropScale(dims, kind)), MAX_CROP_SCALE);
      const shrink = 1 - from.scale / scale;
      const next = clampCrop(
        {
          x: from.x + (x + around.x * shrink) * (rect.width / dims.width),
          y: from.y + (y + around.y * shrink) * (rect.height / dims.height),
          scale,
        },
        dims,
        kind,
      );
      cropRef.current = next;
      setCrop(next);
    },
    [dims, kind],
  );

  /**
   * Moves the crop from where it last followed the pointers to where they are
   * now, at most once per rendered frame. Each pointer keeps its own two
   * positions, so a finger that lands or lifts moves nothing by itself.
   */
  const followPointers = useCallback(() => {
    if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current);
    animationFrameRef.current = null;
    const pointers = [...pointersRef.current.values()];
    if (!dims || !frame || pointers.length === 0) return;
    const before = gripOf(pointers.map(({ from }) => from));
    const after = gripOf(pointers.map(({ to }) => to));
    for (const pointer of pointers) pointer.from = pointer.to;

    const preview = frame.getBoundingClientRect();
    const fixedCropRect = calculateCropRect(dims, kind, DEFAULT_CROP);
    const width =
      kind === "banner" ? preview.width * (fixedCropRect.width / dims.width) : preview.width;
    const height =
      kind === "banner" ? preview.height * (fixedCropRect.height / dims.height) : preview.height;
    // A frame with no laid-out size would turn every move into a division by
    // zero; there is nothing to pan against.
    if (width === 0 || height === 0) return;
    applyChange({
      x: (before.x - after.x) / width,
      y: (before.y - after.y) / height,
      zoom: after.spread / before.spread,
      around: {
        x: (after.x - preview.left - preview.width / 2) / width,
        y: (after.y - preview.top - preview.height / 2) / height,
      },
    });
  }, [applyChange, dims, frame, kind]);

  /** Changes the latest crop, never one captured by a listener that outlives many renders. */
  const changeCrop = useCallback(
    (change: CropChange) => {
      followPointers();
      applyChange(change);
    },
    [applyChange, followPointers],
  );

  useEffect(
    () => () => {
      if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current);
    },
    [],
  );

  useEffect(() => {
    let objectUrl: string | null = null;
    let cancelled = false;

    createImageBitmap(file, { imageOrientation: "from-image" })
      .then((bitmap) => {
        // Closed on both paths: a bitmap holds decoded pixels outside the JS
        // heap (up to 50 MP here), so a cancelled decode that simply returned
        // would strand hundreds of megabytes per choose-and-cancel cycle.
        const dimensions = { width: bitmap.width, height: bitmap.height };
        bitmap.close();
        // The URL is minted only once the decode has succeeded, so a cancelled
        // or failed pick never allocates one to leak.
        if (cancelled) return;
        objectUrl = URL.createObjectURL(file);
        setSource({ dims: dimensions, url: objectUrl });
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file]);

  useEffect(() => {
    if (!frame) return;
    const onWheel = (event: WheelEvent) => {
      // The page must not scroll while the person is zooming the crop.
      event.preventDefault();
      changeCrop({ zoom: event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP });
    };
    // Not React's `onWheel`: React attaches wheel passively at the root, so a
    // passive handler cannot `preventDefault()` and the page would scroll
    // behind the dialog while the person zooms.
    frame.addEventListener("wheel", onWheel, { passive: false });
    return () => frame.removeEventListener("wheel", onWheel);
  }, [changeCrop, frame]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const change = KEY_CHANGES.get(event.key);
    // With a modifier these belong to the browser: page zoom, back and forward.
    if (!change || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    changeCrop(change);
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    // Two fingers make a pinch; a third one has nothing to add.
    if (!dims || !frame || pointersRef.current.size === 2) return;
    frame.setPointerCapture(event.pointerId);
    followPointers();
    const at = { x: event.clientX, y: event.clientY };
    pointersRef.current.set(event.pointerId, { from: at, to: at });
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const pointer = pointersRef.current.get(event.pointerId);
    if (!pointer) return;
    pointer.to = { x: event.clientX, y: event.clientY };
    animationFrameRef.current ??= requestAnimationFrame(followPointers);
  }

  function onPointerEnd(event: PointerEvent<HTMLDivElement>) {
    followPointers();
    pointersRef.current.delete(event.pointerId);
  }

  const label = kind === "avatar" ? m.settings_avatar_label() : m.settings_banner_label();
  const frameStyle: CSSProperties = { aspectRatio: `${frameAspect}` };
  if (kind === "banner" && dims) {
    frameStyle.width = `min(100%, ${BANNER_PREVIEW_MAX_HEIGHT_DVH * frameAspect}dvh)`;
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent
        className={cn(
          "max-h-[calc(100dvh-2rem)] overflow-y-auto [&>*]:shrink-0",
          kind === "banner" && "max-w-5xl",
        )}
      >
        <DialogHeader>
          <DialogTitle>{m.settings_image_crop_title({ label })}</DialogTitle>
          <DialogDescription>{m.settings_image_crop_hint()}</DialogDescription>
        </DialogHeader>

        <div className="px-6 pb-2">
          {failed ? (
            <p className="text-destructive text-sm">{m.validation_image_unreadable()}</p>
          ) : (
            <div
              ref={frameRef}
              // An application, so a screen reader passes the arrow keys on.
              role="application"
              aria-label={label}
              tabIndex={0}
              className="bg-muted focus-visible:ring-ring/50 relative mx-auto w-full cursor-grab touch-none overflow-hidden rounded-lg outline-none select-none focus-visible:ring-[3px] active:cursor-grabbing"
              style={frameStyle}
              onKeyDown={onKeyDown}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={(event) => {
                onPointerMove(event);
                onPointerEnd(event);
              }}
              // Not a move: a cancelled touch may not say where it was.
              onPointerCancel={onPointerEnd}
            >
              {source && (
                <>
                  <img
                    src={source.url}
                    alt=""
                    draggable={false}
                    className="absolute max-w-none will-change-transform"
                    style={imageStyle(source.dims, kind, crop)}
                  />
                  {kind === "avatar" ? (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 left-1/2 rounded-full border border-white/90 shadow-[0_0_0_9999px_rgb(0_0_0/0.28)]"
                      style={{
                        width: "100%",
                        height: "100%",
                        transform: "translate(-50%, -50%)",
                      }}
                    />
                  ) : (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute rounded-lg border border-white/90 shadow-[0_0_0_9999px_rgb(0_0_0/0.38)]"
                      style={fixedCropFrameStyle(source.dims)}
                    />
                  )}
                </>
              )}
            </div>
          )}
          {!failed && (
            <div className="mt-3 flex justify-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={m.settings_image_crop_zoom_out()}
                // Zooming in and back out can land a rounding error above the minimum.
                disabled={!dims || crop.scale - minCropScale(dims, kind) < 1e-9}
                focusableWhenDisabled
                className={ZOOM_BUTTON_CLASS}
                onClick={() => changeCrop({ zoom: 1 / ZOOM_STEP })}
              >
                <Minus />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={m.settings_image_crop_zoom_in()}
                disabled={!dims || crop.scale >= MAX_CROP_SCALE}
                focusableWhenDisabled
                className={ZOOM_BUTTON_CLASS}
                onClick={() => changeCrop({ zoom: ZOOM_STEP })}
              >
                <Plus />
              </Button>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            {m.common_cancel()}
          </Button>
          <Button type="button" onClick={() => onApply(cropRef.current)} disabled={!dims}>
            {m.settings_image_crop_apply()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Maps the selected source rectangle onto the fixed crop frame. Width and
 * height describe the source only and stay unchanged while interacting;
 * compositor-only transforms handle every pan and zoom frame.
 */
function imageStyle(
  dims: { width: number; height: number },
  kind: ImageKind,
  crop: Crop,
): CSSProperties {
  const fixedCropRect = calculateCropRect(dims, kind, DEFAULT_CROP);
  const cropRect = calculateCropRect(dims, kind, crop);
  const previewRect =
    kind === "banner" ? { x: 0, y: 0, width: dims.width, height: dims.height } : fixedCropRect;
  const scaleX = fixedCropRect.width / cropRect.width;
  const scaleY = fixedCropRect.height / cropRect.height;
  const width = (dims.width / previewRect.width) * 100;
  const height = (dims.height / previewRect.height) * 100;
  const left = ((fixedCropRect.x - cropRect.x * scaleX - previewRect.x) / previewRect.width) * 100;
  const top = ((fixedCropRect.y - cropRect.y * scaleY - previewRect.y) / previewRect.height) * 100;
  return {
    width: `${width}%`,
    height: `${height}%`,
    left: "0%",
    top: "0%",
    transform: `translate3d(${(left / width) * 100}%, ${(top / height) * 100}%, 0) scale(${scaleX}, ${scaleY})`,
    transformOrigin: "top left",
  };
}

/** Positions the fixed 3:1 crop frame over the full-source banner preview. */
function fixedCropFrameStyle(dims: ImageSize): CSSProperties {
  const rect = calculateCropRect(dims, "banner", DEFAULT_CROP);
  return {
    width: `${(rect.width / dims.width) * 100}%`,
    height: `${(rect.height / dims.height) * 100}%`,
    left: `${(rect.x / dims.width) * 100}%`,
    top: `${(rect.y / dims.height) * 100}%`,
  };
}
