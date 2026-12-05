/** Parse Edit-Script into disjoint, protected-prefix-aware instructions. */

export interface Instruction {
  op: "keep" | "truncate" | "drop";
  from: number;
  to: number;
  range: boolean;
  text?: string;
  bytes?: number;
}

interface Script {
  instructions: Instruction[];
  summary?: string;
  skipped?: string;
}

const INVALID_EDITS = "Skipped invalid, conflicting, or protected edits.";
const START = /^start[ \t]+#(\d+)$/;
const EDIT = /^(keep|truncate|drop)[ \t]+#(\d+)(?:~(\d+))?(?:[ \t]+(?:("(?:[^"\\]|\\.)*")|(\d+)))?$/;
const SCRIPT_OPENING = /^(?:(?:start|keep|truncate|drop)[ \t]+#\d+|summary>$)/;
const EXTRA_RANGE_HASH = /^(?:keep|truncate|drop)[ \t]+#\d+~#\d+/;

export function extractTextScript(text: string): string | undefined {
  const payload = text.trimStart();
  const fenced = /^```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(payload.trimEnd());
  const script = (fenced?.[1] ?? payload).trimStart();
  const newline = script.indexOf("\n");
  const firstLine = newline === -1 ? script : script.slice(0, newline);
  return SCRIPT_OPENING.test(firstLine.trimEnd()) ? script : undefined;
}

export function parseScript(
  source: string, rows: readonly { protected: boolean }[],
): Script | { reason: string; repair?: true } {
  const lines = source.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== "");
  const startMatch = first === -1 ? null : START.exec(lines[first].trim());
  if (!startMatch) return { reason: "The first line must be start #N.", repair: true };
  const start = Number(startMatch[1]);
  if (!Number.isSafeInteger(start) || start > rows.length) {
    return { reason: `The start line must use an index from #0 to #${rows.length}.` };
  }

  const protectedCount = new Uint32Array(rows.length + 1);
  for (let i = 0; i < rows.length; i++) {
    protectedCount[i + 1] = protectedCount[i] + Number(rows[i].protected);
  }

  const candidates: Instruction[] = [];
  let summary: string | undefined;
  let skipped: string | undefined;
  for (let i = first + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line === "summary>") {
      const body = lines.slice(i + 1).join("\n");
      if (start < rows.length && body.trim()) summary = body;
      else skipped ??= INVALID_EDITS;
      break;
    }
    // An ambiguous prefix invalidates the script, including its summary.
    if (/^start\b/.test(line)) return { reason: "The edit plan must have exactly one start line." };
    const match = EDIT.exec(line);
    if (!match) {
      skipped ??= EXTRA_RANGE_HASH.test(line) ? "Write ranges as #A~B, with no # before the second number." : INVALID_EDITS;
      continue;
    }
    const op = match[1] as Instruction["op"];
    const from = Number(match[2]);
    const to = match[3] === undefined ? from : Number(match[3]);
    if (from < start || from > to || to >= rows.length ||
        (op !== "keep" && protectedCount[to + 1] !== protectedCount[from])) {
      skipped ??= INVALID_EDITS;
      continue;
    }
    const bytes = match[5] === undefined ? undefined : Number(match[5]);
    if ((op !== "truncate" && (match[4] !== undefined || bytes !== undefined)) ||
        (bytes !== undefined && !Number.isSafeInteger(bytes))) {
      skipped ??= INVALID_EDITS;
      continue;
    }
    let text: string | undefined;
    if (match[4] !== undefined) {
      try {
        text = JSON.parse(match[4]) as string;
      } catch {
        skipped ??= INVALID_EDITS;
        continue;
      }
    }
    candidates.push({ op, from, to, range: match[3] !== undefined, text, bytes });
  }

  // All instructions in an overlapping cluster fall back to keep.
  candidates.sort((a, b) => a.from - b.from);
  const instructions: Instruction[] = [];
  for (let i = 0; i < candidates.length;) {
    const instruction = candidates[i];
    let end = instruction.to;
    let j = i + 1;
    while (j < candidates.length && candidates[j].from <= end) {
      end = Math.max(end, candidates[j++].to);
    }
    if (j > i + 1) skipped ??= INVALID_EDITS;
    else if (instruction.op !== "keep") instructions.push(instruction);
    i = j;
  }
  return { instructions, summary, skipped };
}
