/** Measure JSON, preview bounded prefixes and fit tool arguments to a UTF-8 byte budget. */

import { Buffer } from "node:buffer";

function utf8Width(point: number): number {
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

const special = /["\\\u0000-\u001f\uD800-\uDFFF]/u;

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function jsonEscapeWidth(code: number): number {
  if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) return 2;
  return code < 32 || (code >= 0xd800 && code <= 0xdfff) ? 6 : 0;
}

function quotedLength(value: string): number {
  let length = value.length + 2;
  if (!special.test(value)) return length;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && isLowSurrogate(value.charCodeAt(i + 1))) {
      i++;
    } else {
      const width = jsonEscapeWidth(code);
      if (width) length += width - 1;
    }
  }
  return length;
}

interface JsonWriter {
  readonly done: boolean;
  text(value: string): void;
  string(value: string): void;
  key(value: string): void;
}

class JsonShape {
  length = 0;
  prefix = "";
  constructor(readonly limit: number) {}

  get done(): boolean {
    return this.limit > 0 && this.prefix.length >= this.limit;
  }

  text(text: string): void {
    if (this.limit === 0) {
      this.length += text.length;
    } else {
      this.prefix += text.slice(0, this.limit - this.prefix.length);
    }
  }

  string(value: string): void {
    if (this.limit === 0) {
      this.length += quotedLength(value);
      return;
    }
    const room = this.limit - this.prefix.length;
    let end = room - 1;
    const last = value.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff && isLowSurrogate(value.charCodeAt(end))) end++;
    // Escaping can only expand the string. A bounded slice suffices for native escaping.
    this.text(JSON.stringify(value.length <= end ? value : value.slice(0, end)));
  }

  key(value: string): void {
    this.string(value);
  }
}

function asJson(value: unknown, key: string | number): unknown {
  if (value !== null && (typeof value === "object" || typeof value === "function") &&
      "toJSON" in value && typeof value.toJSON === "function") {
    return value.toJSON(String(key));
  }
  return value;
}

function omitted(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function visit(shape: JsonWriter, value: unknown): void {
  if (shape.done) return;
  if (value === null || omitted(value)) {
    shape.text("null");
  } else if (typeof value === "string") {
    shape.string(value);
  } else if (typeof value === "number") {
    shape.text(Number.isFinite(value) ? String(value) : "null");
  } else if (typeof value === "boolean") {
    shape.text(value ? "true" : "false");
  } else if (Array.isArray(value)) {
    shape.text("[");
    for (let i = 0; i < value.length && !shape.done; i++) {
      if (i > 0) shape.text(",");
      if (!shape.done) visit(shape, asJson(value[i], i));
    }
    shape.text("]");
  } else if (typeof value === "object") {
    shape.text("{");
    if (shape.done) return;
    let first = true;
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length && !shape.done; i++) {
      const key = keys[i];
      const child = asJson((value as Record<string, unknown>)[key], key);
      if (omitted(child)) continue;
      if (!first) shape.text(",");
      first = false;
      if (!shape.done) shape.key(key);
      shape.text(":");
      visit(shape, child);
    }
    shape.text("}");
  } else {
    throw new TypeError("Cannot serialize this value as JSON");
  }
}

function writeJson(writer: JsonWriter, value: unknown): void {
  visit(writer, asJson(value, ""));
}

export function jsonLength(value: unknown): number {
  const shape = new JsonShape(0);
  writeJson(shape, value);
  return shape.length;
}

export function jsonPrefix(value: unknown, limit: number): string {
  if (limit <= 0) return "";
  const shape = new JsonShape(limit);
  writeJson(shape, value);
  return shape.prefix;
}

/** Share measurements of arguments between the planning budget, hints, and their retries. */
export function memoizeJsonLength(): typeof jsonLength {
  const lengths = new WeakMap<object, number>();
  return (value) => {
    if (value === null || typeof value !== "object") return jsonLength(value);
    const previous = lengths.get(value);
    if (previous !== undefined) return previous;
    const length = jsonLength(value);
    lengths.set(value, length);
    return length;
  };
}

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
