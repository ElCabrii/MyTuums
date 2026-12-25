/** An application extension that starts with the loop count, from its label to that count. */
const LOOP_COUNT_HEADERS = ["\xff\x0bNETSCAPE2.0\x03\x01", "\xff\x0bANIMEXTS1.0\x03\x01"].map(
  (header) => Uint8Array.from(header, (character) => character.charCodeAt(0)),
);

/**
 * A copy of a GIF without its metadata (issue #207).
 *
 * Frames, their timing and the loop count stay byte for byte, so the copy plays the
 * same and never outweighs its source. The rest goes: comments, plain text, and
 * application data such as XMP, which can say where and by whom the picture was made.
 *
 * It walks the blocks without checking them, so call it only on bytes that
 * `acceptPostImage` accepted.
 */
export function gifWithoutMetadata(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  // What stays moves to the front of one buffer: 5 MB can hold over a million blocks, too many
  // for a list of parts.
  const copy = new Uint8Array(bytes);
  // The signature and the screen, then the colours every frame shares.
  let offset = 13 + colorTableSize(bytes[10]);
  let size = offset;
  const keep = (start: number, end: number) => {
    copy.copyWithin(size, start, end);
    size += end - start;
  };

  while (offset < bytes.length) {
    const start = offset;
    if (bytes[start] === 0x2c) {
      offset = afterSubBlocks(bytes, start + 11 + colorTableSize(bytes[start + 9]));
      keep(start, offset);
    } else if (bytes[start] === 0x21) {
      offset = afterSubBlocks(bytes, start + 2);
      const kept = keptExtensionSize(bytes, start);
      if (kept > 0) {
        keep(start, start + kept);
        copy[size++] = 0;
      }
    } else {
      keep(start, bytes.length);
      break;
    }
  }
  return copy.subarray(0, size);
}

/** How much of an extension the copy needs, up to its terminator: none of it for metadata. */
function keptExtensionSize(bytes: Uint8Array, start: number): number {
  // A Graphic Control Extension: the next frame's delay, disposal and transparent colour.
  if (bytes[start + 1] === 0xf9) return 7;
  const isLoopCount = LOOP_COUNT_HEADERS.some((header) =>
    header.every((byte, index) => bytes[start + 1 + index] === byte),
  );
  return isLoopCount ? 18 : 0;
}

/** The bytes of the colour table a packed field announces. */
function colorTableSize(packed: number): number {
  return packed & 0x80 ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
}

/** The offset after a run of sub-blocks: each starts with its length, and a zero ends the run. */
function afterSubBlocks(bytes: Uint8Array, offset: number): number {
  while (bytes[offset] > 0) offset += bytes[offset] + 1;
  return offset + 1;
}
