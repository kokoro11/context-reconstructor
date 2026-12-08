/** Fit JSON to a UTF-8 byte limit by shortening string values, never keys or structure. */

import { Buffer } from "node:buffer";
import { jsonEscapeWidth, writeJson, type JsonWriter } from "./json-shape.ts";
import { utf8Width } from "./prefix.ts";

const ELLIPSIS = "…";
const ELLIPSIS_BYTES = 3;

type StringSlot = { value: string; index: number; bytes: number };
type Scan = { end: number; bytes: number };

function scanString(value: string, limit: number, result: Scan): void {
  let end = 0;
  let bytes = 0;
  while (end < value.length) {
    const point = value.codePointAt(end)!;
    const width = jsonEscapeWidth(point) || utf8Width(point);
    if (bytes + width > limit) break;
    bytes += width;
    end += point > 0xffff ? 2 : 1;
  }
  result.end = end;
  result.bytes = bytes;
}

class JsonSkeleton implements JsonWriter {
  readonly parts: string[] = [];
  readonly strings: StringSlot[] = [];
  bytes = 0;

  constructor(readonly limit: number) {}

  get done(): boolean {
    return this.bytes > this.limit;
  }

  text(value: string): void {
    // Structural punctuation and non-string JSON literals are ASCII.
    this.bytes += value.length;
    if (!this.done) this.parts.push(value);
  }

  key(value: string): void {
    if (value.length + 2 > this.limit - this.bytes) {
      this.bytes = this.limit + 1;
      return;
    }
    const key = JSON.stringify(value);
    this.bytes += Buffer.byteLength(key, "utf8");
    if (!this.done) this.parts.push(key);
  }

  string(value: string): void {
    const index = this.parts.length;
    this.text('""');
    if (value && !this.done) this.strings.push({ value, index, bytes: 0 });
  }
}

export function truncateJson(value: unknown, limit: number): string | undefined {
  const skeleton = new JsonSkeleton(limit);
  writeJson(skeleton, value);
  if (skeleton.done) return undefined;

  const { parts, strings } = skeleton;
  let remaining = limit - skeleton.bytes;
  let total = 0;
  const scan: Scan = { end: 0, bytes: 0 };
  for (const slot of strings) {
    scanString(slot.value, remaining, scan);
    slot.bytes = scan.end === slot.value.length ? scan.bytes : remaining + 1;
    total += slot.bytes;
  }

  const needsClipping = total > remaining;
  // Spend unused shares from short values on the longer ones. Keep output order via the slot index.
  if (needsClipping) strings.sort((a, b) => a.bytes - b.bytes);
  for (let i = 0; i < strings.length; i++) {
    const { value, index, bytes } = strings[i];
    const allowance = needsClipping ? Math.floor(remaining / (strings.length - i)) : bytes;
    if (bytes <= allowance) {
      parts[index] = JSON.stringify(value);
      remaining -= bytes;
    } else if (allowance > 0) {
      const mark = allowance >= ELLIPSIS_BYTES;
      const markerBytes = mark ? ELLIPSIS_BYTES : 0;
      scanString(value, allowance - markerBytes, scan);
      parts[index] = JSON.stringify(value.slice(0, scan.end) + (mark ? ELLIPSIS : ""));
      remaining -= scan.bytes + markerBytes;
    }
  }
  return parts.join("");
}
