import { describe, expect, it } from "vitest";
import { carriesLocation } from "./image-location.js";

/** A little-endian TIFF whose first directory holds one entry with `tag`. */
function tiff(tag: number): number[] {
  return [
    0x49,
    0x49,
    0x2a,
    0x00,
    8,
    0,
    0,
    0,
    1,
    0,
    tag & 0xff,
    tag >> 8,
    4,
    0,
    1,
    0,
    0,
    0,
    26,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  ];
}

const ascii = (text: string) => Array.from(text, (character) => character.charCodeAt(0));
const exif = (tag: number) => [...ascii("Exif"), 0, 0, ...tiff(tag)];
const xmp = (body: string) => [...ascii("http://ns.adobe.com/xap/1.0/"), 0, ...ascii(body)];
const be16 = (value: number) => [value >> 8, value & 0xff];
const be32 = (value: number) => [
  value >>> 24,
  (value >> 16) & 0xff,
  (value >> 8) & 0xff,
  value & 0xff,
];
const le32 = (value: number) => [
  value & 0xff,
  (value >> 8) & 0xff,
  (value >> 16) & 0xff,
  value >>> 24,
];

function jpeg(app1: number[]): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe1,
    ...be16(app1.length + 2),
    ...app1,
    0xff,
    0xda,
    0,
    2,
    0xff,
    0xd9,
  ]);
}

function png(type: string, data: number[]): Uint8Array {
  const chunk = (name: string, body: number[]) => [
    ...be32(body.length),
    ...ascii(name),
    ...body,
    0,
    0,
    0,
    0,
  ];
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk(type, data),
    ...chunk("IEND", []),
  ]);
}

function webp(type: string, data: number[]): Uint8Array {
  const body = [
    ...ascii("WEBP"),
    ...ascii(type),
    ...le32(data.length),
    ...data,
    ...(data.length % 2 ? [0] : []),
  ];
  return new Uint8Array([...ascii("RIFF"), ...le32(body.length), ...body]);
}

const GPS = 0x8825;
const ORIENTATION = 0x0112;

describe("carriesLocation", () => {
  it.each([
    ["a JPEG EXIF GPS directory", jpeg(exif(GPS)), "image/jpeg"],
    [
      "JPEG XMP coordinates",
      jpeg(xmp("<exif:GPSLatitude>48,51N</exif:GPSLatitude>")),
      "image/jpeg",
    ],
    ["a PNG eXIf GPS directory", png("eXIf", tiff(GPS)), "image/png"],
    [
      "PNG XMP coordinates",
      png("iTXt", ascii("XML:com.adobe.xmp\0\0\0\0\0exif:GPSLongitude")),
      "image/png",
    ],
    ["a WebP EXIF GPS directory", webp("EXIF", exif(GPS)), "image/webp"],
    ["WebP XMP coordinates", webp("XMP ", ascii("exif:GPSLatitude")), "image/webp"],
  ] as const)("finds %s", (_name, bytes, type) => {
    expect(carriesLocation(bytes, type)).toBe(true);
  });

  it.each([
    ["EXIF without a GPS directory", jpeg(exif(ORIENTATION)), "image/jpeg"],
    [
      "XMP without coordinates",
      webp("XMP ", ascii("<xmp:CreatorTool>x</xmp:CreatorTool>")),
      "image/webp",
    ],
    ["a truncated EXIF block", jpeg([...ascii("Exif"), 0, 0, 0x49, 0x49]), "image/jpeg"],
    [
      "a GIF without XMP",
      new Uint8Array([...ascii("GIF89a"), ...ascii("GPSLatitude")]),
      "image/gif",
    ],
  ] as const)("accepts %s", (_name, bytes, type) => {
    expect(carriesLocation(bytes, type)).toBe(false);
  });
});
