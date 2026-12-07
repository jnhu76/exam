/**
 * Returns the UTF-8 byte length of a string WITHOUT relying on `TextEncoder`
 * or `Buffer`, so it type-checks in every consumer (Node and browser) under a
 * plain ES2022 lib. The technique collapses UTF-16 surrogate pairs first
 * (each astral-plane code point is 4 UTF-8 bytes), then expands the BMP ranges
 * to one '#' per UTF-8 byte they consume (2-byte, 3-byte), leaving ASCII at 1.
 *
 * The single implementation of "how many bytes does this string take": every
 * byte-bounded envelope (client-event metadata, the roster snapshot) measures
 * in bytes rather than UTF-16 code units — a code-unit count lets multi-byte
 * content (CJK, emoji) inflate to up to 4x the byte limit.
 */
export function utf8ByteLength(str: string): number {
  return str
    .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "####") // astral pair = 4 bytes
    .replace(/[\u0800-\uFFFF]/g, "###") // 3-byte BMP range
    .replace(/[\u0080-\u07FF]/g, "##").length; // 2-byte range // remaining chars (ASCII + the substituted '#'s) are 1 byte each
}
