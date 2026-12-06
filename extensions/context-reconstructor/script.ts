/** Parse Edit-Script into disjoint, protected-prefix-aware instructions. */

interface Target {
  from: number;
  to: number;
}

type Instruction = Target & (
  | { op: "keep" }
  | { op: "drop" }
  | { op: "truncate"; limit: number }
  | { op: "replace"; text: string; range: boolean }
);

interface Script {
  start: number;
  instructions: Instruction[];
  dropThinkLimit?: number;
  summary?: string;
  skipped?: string;
}

export interface PlanRejection {
  reason: string;
  retry?: "format" | "rewrite";
}

export const REJECT_MARKER = "<<<fail_current_reconstruct>>>";

const SKIPPED_TARGETS = "Skipped invalid targets, protected entries, or conflicting ranges.";
const START = /^start[ \t]+#(\d+)$/;
const EDIT = /^(keep|truncate|drop)[ \t]+#(\d+)(?:[ \t]*~[ \t]*#?(\d+))?(?:[ \t]+(?:("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\d+)))?$/;
const DROP_ALL_THINK = /^drop_all_think[ \t]+(\d+)$/;
const SCRIPT_OPENING = /^(?:(?:start|keep|truncate|drop)[ \t]+#\d+|summary>$)/;

export function extractTextScript(text: string): string | undefined {
  const payload = text.trimStart();
  const fenced = /^```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(payload.trimEnd());
  const script = (fenced?.[1] ?? payload).trimStart();
  if (script.includes(REJECT_MARKER)) return script;
  const newline = script.indexOf("\n");
  const firstLine = (newline === -1 ? script : script.slice(0, newline)).trimEnd();
  return SCRIPT_OPENING.test(firstLine) || DROP_ALL_THINK.test(firstLine) ? script : undefined;
}

function formatError(line: number, message: string): PlanRejection {
  return { reason: `Line ${line + 1}: ${message}`, retry: "format" };
}

function decodeReplacement(literal: string): string {
  const delimiter = literal[0];
  if (delimiter === '"') return JSON.parse(literal) as string;
  // Normalize the delimiter and preserve other escapes for JSON to validate.
  const body = literal.slice(1, -1).replace(/\\.|"/g, (token) =>
    token === '"' ? '\\"' : token[1] === delimiter ? delimiter : token,
  );
  return JSON.parse(`"${body}"`) as string;
}

export function parseScript(
  source: string, rows: readonly { protected: boolean }[],
): Script | PlanRejection {
  // Reject the whole draft, even when the marker is in quoted text or a summary.
  if (source.includes(REJECT_MARKER)) return { reason: "The model flagged this edit plan for rejection.", retry: "rewrite" };
  const lines = source.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== "");
  const startMatch = first === -1 ? null : START.exec(lines[first].trim());
  if (!startMatch) return { reason: "The first line must be start #N.", retry: "format" };
  const start = Number(startMatch[1]);
  if (!Number.isSafeInteger(start) || start > rows.length) {
    return { reason: `The start line must use an index from #0 to #${rows.length}.`, retry: "rewrite" };
  }

  const protectedCount = new Uint32Array(rows.length + 1);
  for (let i = 0; i < rows.length; i++) {
    protectedCount[i + 1] = protectedCount[i] + Number(rows[i].protected);
  }

  const candidates: Instruction[] = [];
  let dropThinkLimit: number | undefined;
  let summary: string | undefined;
  let skipped: string | undefined;
  for (let i = first + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line === "summary>") {
      const body = lines.slice(i + 1).join("\n");
      if (body.trim()) {
        if (start < rows.length) summary = body;
        else skipped ??= "Skipped the summary because start is past the last entry.";
      }
      break;
    }
    const dropThink = DROP_ALL_THINK.exec(line);
    if (dropThink) {
      const limit = Number(dropThink[1]);
      if (!Number.isSafeInteger(limit)) return formatError(i, "drop_all_think requires a nonnegative safe integer.");
      dropThinkLimit = limit;
      continue;
    }
    // An ambiguous prefix invalidates the script, including its summary.
    if (/^start\b/.test(line)) return formatError(i, "The edit plan must have exactly one start line.");
    const match = EDIT.exec(line);
    if (!match) return formatError(i, "Expected a valid keep, drop, truncate, drop_all_think, or summary> instruction.");
    const op = match[1];
    const from = Number(match[2]);
    const to = match[3] === undefined ? from : Number(match[3]);
    const quoted = match[4];
    const digits = match[5];
    let instruction: Instruction;
    if (op === "keep" || op === "drop") {
      if (quoted !== undefined || digits !== undefined) return formatError(i, `${op} accepts only an index or range.`);
      instruction = { op, from, to };
    } else if (quoted !== undefined) {
      try {
        instruction = { op: "replace", from, to, text: decodeReplacement(quoted), range: match[3] !== undefined };
      } catch {
        return formatError(i, "The truncate replacement contains an invalid escape or control character.");
      }
    } else if (digits !== undefined) {
      const limit = Number(digits);
      if (!Number.isSafeInteger(limit)) return formatError(i, "The truncate limit must be a nonnegative safe integer.");
      instruction = { op: "truncate", from, to, limit };
    } else {
      return formatError(i, "truncate requires a nonnegative integer or quoted text.");
    }
    if (from < start || from > to || to >= rows.length ||
        (op !== "keep" && protectedCount[to + 1] - protectedCount[from] === to - from + 1)) {
      skipped ??= SKIPPED_TARGETS;
    } else {
      candidates.push(instruction);
    }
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
    if (j > i + 1) {
      skipped ??= SKIPPED_TARGETS;
      instructions.push({ op: "keep", from: instruction.from, to: end });
    } else {
      instructions.push(instruction);
    }
    i = j;
  }
  return { start, instructions, dropThinkLimit, summary, skipped };
}
