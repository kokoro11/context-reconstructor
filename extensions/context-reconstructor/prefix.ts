/** Clip history previews and stubs at UTF-8 character boundaries. */

export function utf8Width(point: number): number {
  return point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
}

export function utf8Prefix(text: string, limit: number): string {
  let end = 0;
  let remaining = limit;
  while (end < text.length) {
    const point = text.codePointAt(end)!;
    const bytes = utf8Width(point);
    if (bytes > remaining) break;
    remaining -= bytes;
    end += bytes === 4 ? 2 : 1;
  }
  return end === text.length ? text : text.slice(0, end);
}
