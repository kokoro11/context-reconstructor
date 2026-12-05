/** Shared limits for truncation and UTF-8 clipping for history previews and stubs. */

export const DEFAULT_PREFIX_BYTES = 128;
export const DEFAULT_THINK_TOKENS = 128;

export function utf8Prefix(text: string, limit: number): string {
  let end = 0;
  let remaining = limit;
  while (end < text.length) {
    const point = text.codePointAt(end)!;
    const bytes = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (bytes > remaining) break;
    remaining -= bytes;
    end += bytes === 4 ? 2 : 1;
  }
  return end === text.length ? text : text.slice(0, end);
}
