/**
 * Shared UTF-8 byte <-> UTF-16 code-unit offset utilities used at the boundary between
 * Rust Tree-sitter (UTF-8 byte offsets) and CodeMirror 6 / JavaScript (UTF-16 indices).
 */

/**
 * Builds a lookup table mapping UTF-8 byte offset -> UTF-16 code unit index,
 * or returns `null` as a zero-allocation fast path when `text` is pure ASCII.
 */
export function buildByteToUtf16Table(text: string): Uint32Array | null {
  if (!/[^\x00-\x7f]/.test(text)) return null;
  const table = new Uint32Array(new TextEncoder().encode(text).length + 1);
  let byte = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const bytes = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    table.fill(i, byte, byte + bytes);
    byte += bytes;
    i += cp > 65535 ? 2 : 1;
  }
  table[byte] = text.length;
  return table;
}

/** Computes the UTF-8 byte length of `text.slice(0, charPos)` in a single pass. */
export function utf8ByteOffsetAt(text: string, charPos = text.length): number {
  let bytes = 0;
  const limit = Math.min(charPos, text.length);
  for (let i = 0; i < limit; ) {
    const cp = text.codePointAt(i)!;
    bytes += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    i += cp > 65535 ? 2 : 1;
  }
  return bytes;
}
