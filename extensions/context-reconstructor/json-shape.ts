/** Measure JSON data or read its opening characters without building the full string. */

const special = /["\\\u0000-\u001f\uD800-\uDFFF]/u;

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function jsonEscapeWidth(code: number): number {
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

export interface JsonWriter {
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

export function writeJson(writer: JsonWriter, value: unknown): void {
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
