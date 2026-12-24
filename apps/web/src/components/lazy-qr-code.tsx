import { lazy, type ComponentType } from "react";

/**
 * The QR library loads with the first code shown. If it fails to load, the text
 * key beside the code still works, so show nothing.
 */
export const QRCode = lazy<ComponentType<{ value: string; size?: number }>>(() =>
  import("react-qr-code").catch(() => ({ default: () => null })),
);
