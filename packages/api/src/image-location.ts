/**
 * Whether an uploaded post or message image still carries a location.
 *
 * Every client must re-encode post and message images to plain pixels before
 * upload (the web does it with a canvas, which emits no metadata at all), so
 * an accepted image never tells viewers where it was taken. This check makes
 * that guarantee independent of client behavior: an image whose EXIF block
 * holds a GPS directory, or whose XMP packet names GPS coordinates, is refused
 * rather than silently stored. Re-encoding on the server was rejected: the
 * Worker has no image codec, and Cloudflare Images would re-encode the web's
 * already-clean output a second time (see the contract doc's question 9).
 *
 * Pure byte walking with bounds checks; malformed structure reads as "no
 * location" here because the structural validators reject it separately.
 */
import { ORPCError } from "@orpc/server";
import type { AllowedImageType } from "./constants.js";

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
const GPS_IFD_TAG = 0x8825;
const XMP_GPS_MARKERS = ["GPSLatitude", "GPSLongitude"];

function startsWith(bytes: Uint8Array, offset: number, prefix: readonly number[]): boolean {
  return prefix.every((value, index) => bytes[offset + index] === value);
}

function ascii(text: string): number[] {
  return Array.from(text, (character) => character.charCodeAt(0));
}

function contains(bytes: Uint8Array, needle: readonly number[]): boolean {
  for (let index = 0; index + needle.length <= bytes.length; index += 1) {
    if (bytes[index] === needle[0] && startsWith(bytes, index, needle)) return true;
  }
  return false;
}

function xmpNamesLocation(bytes: Uint8Array): boolean {
  return XMP_GPS_MARKERS.some((marker) => contains(bytes, ascii(marker)));
}

/** A TIFF structure (an EXIF payload) whose first directory points at GPS data. */
function tiffHasGps(tiff: Uint8Array): boolean {
  if (tiff.length < 8) return false;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return false;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const directory = view.getUint32(4, little);
  if (directory + 2 > tiff.length) return false;
  const entries = view.getUint16(directory, little);
  for (let entry = 0; entry < entries; entry += 1) {
    const offset = directory + 2 + entry * 12;
    if (offset + 12 > tiff.length) return false;
    if (view.getUint16(offset, little) === GPS_IFD_TAG) return true;
  }
  return false;
}

/** An EXIF payload, with or without the `Exif\0\0` prefix WebP and JPEG may carry. */
function exifHasGps(payload: Uint8Array): boolean {
  return tiffHasGps(startsWith(payload, 0, EXIF_HEADER) ? payload.subarray(6) : payload);
}

function jpegHasLocation(bytes: Uint8Array): boolean {
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];
    // Start of scan or end of image: no metadata segments follow.
    if (marker === 0xda || marker === 0xd9) return false;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    const length = ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0);
    if (length < 2) return false;
    const segment = bytes.subarray(offset + 4, offset + 2 + length);
    if (marker === 0xe1 && (exifHasGps(segment) || xmpNamesLocation(segment))) return true;
    offset += 2 + length;
  }
  return false;
}

function pngHasLocation(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "eXIf" && tiffHasGps(data)) return true;
    // Uncompressed XMP lives in iTXt (or, from some tools, tEXt).
    if ((type === "iTXt" || type === "tEXt") && xmpNamesLocation(data)) return true;
    if (type === "IEND") return false;
    offset += 12 + length;
  }
  return false;
}

function webpHasLocation(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = String.fromCharCode(...bytes.subarray(offset, offset + 4));
    const length = view.getUint32(offset + 4, true);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "EXIF" && exifHasGps(data)) return true;
    if (type === "XMP " && xmpNamesLocation(data)) return true;
    offset += 8 + length + (length % 2);
  }
  return false;
}

/** GIF has no EXIF; XMP rides in an application extension named `XMP DataXMP`. */
function gifHasLocation(bytes: Uint8Array): boolean {
  return contains(bytes, ascii("XMP DataXMP")) && xmpNamesLocation(bytes);
}

export function carriesLocation(bytes: Uint8Array, type: AllowedImageType): boolean {
  switch (type) {
    case "image/jpeg":
      return jpegHasLocation(bytes);
    case "image/png":
      return pngHasLocation(bytes);
    case "image/webp":
      return webpHasLocation(bytes);
    case "image/gif":
      return gifHasLocation(bytes);
  }
}

/** Refuses a post or message image that still names where it was taken. */
export function refuseLocatedImage(bytes: Uint8Array, type: AllowedImageType): void {
  if (!carriesLocation(bytes, type)) return;
  throw new ORPCError("BAD_REQUEST", {
    message: "Remove the location from this image before sending it.",
    data: { code: "IMAGE_LOCATION_METADATA" },
  });
}
