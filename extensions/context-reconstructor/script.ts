/** Parse Edit-Script into disjoint, protected-prefix-aware instructions. */

export interface Instruction {
  op: "keep" | "truncate" | "drop";
  from: number;
  to: number;
  range: boolean;
  text?: string;
}

interface Script {
  instructions: Instruction[];
  summary?: string;
  skipped: boolean;
}

const START = /^start[ \t]+#(\d+)$/;
const EDIT = /^(keep|truncate|drop)[ \t]+#(\d+)(?:~(\d+))?(?:[ \t]+("(?:[^"\\]|\\.)*"))?$/;

export function extractTextScript(text: string): string | undefined {
  const payload = text.trimStart();
  const fenced = /^```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(payload.trimEnd());
  const script = (fenced?.[1] ?? payload).trimStart();
  const newline = script.indexOf("\n");
  const firstLine = newline === -1 ? script : script.slice(0, newline);
  return START.test(firstLine.trimEnd()) ? script : undefined;
}

export function parseScript(source: string, rows: readonly { protected: boolean }[]): Script {
  const lines = source.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== "");
  const startMatch = first === -1 ? null : START.exec(lines[first].trim());
  if (!startMatch) return { instructions: [], skipped: true };
  const start = Number(startMatch[1]);
  if (!Number.isSafeInteger(start) || start > rows.length) return { instructions: [], skipped: true };

  const protectedCount = new Uint32Array(rows.length + 1);
  for (let i = 0; i < rows.length; i++) {
    protectedCount[i + 1] = protectedCount[i] + Number(rows[i].protected);
  }

  const candidates: Instruction[] = [];
  let summary: string | undefined;
  let skipped = false;
  for (let i = first + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line === "summary>") {
      const body = lines.slice(i + 1).join("\n");
      if (start < rows.length && body.trim()) summary = body;
      else skipped = true;
      break;
    }
    // An ambiguous prefix invalidates the script, including its summary.
    if (/^start\b/.test(line)) return { instructions: [], skipped: true };
    const match = EDIT.exec(line);
    if (!match) {
      skipped = true;
      continue;
    }
    const op = match[1] as Instruction["op"];
    const from = Number(match[2]);
    const to = match[3] === undefined ? from : Number(match[3]);
    if (from < start || from > to || to >= rows.length ||
        (op !== "keep" && protectedCount[to + 1] !== protectedCount[from])) {
      skipped = true;
      continue;
    }
    let text: string | undefined;
    if (match[4] !== undefined) {
      if (op !== "truncate") {
        skipped = true;
        continue;
      }
      try {
        text = JSON.parse(match[4]) as string;
      } catch {
        skipped = true;
        continue;
      }
    }
    candidates.push({ op, from, to, range: match[3] !== undefined, text });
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
    if (j > i + 1) skipped = true;
    else if (instruction.op !== "keep") instructions.push(instruction);
    i = j;
  }
  return { instructions, summary, skipped };
}
