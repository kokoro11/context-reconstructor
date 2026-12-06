/** Parse Edit-Script into disjoint, protected-prefix-aware instructions. */

interface Target {
  from: number;
  to: number;
  line: number;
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

function targetLabel(from: number | string, to: number | string = from): string {
  return from === to ? `#${from}` : `#${from}~${to}`;
}

function rangeIssue({ from, to }: Target, last: number): string | undefined {
  if (from > to) return "the range starts after it ends";
  if (to > last) return `the target is outside the index (#0~${last})`;
}

function describeInstruction({ from, to, op }: Instruction): string {
  return `${op === "replace" ? "truncate" : op} ${targetLabel(from, to)}`;
}

function findConflicts(instructions: readonly Instruction[]): string | undefined {
  let covering: Instruction | undefined;
  let conflicts: string[] | undefined;
  // Sorted by start: the prior range ending farthest right detects any overlap.
  for (const instruction of instructions) {
    if (covering && instruction.from <= covering.to) {
      const overlap = targetLabel(instruction.from, Math.min(instruction.to, covering.to));
      (conflicts ??= []).push(
        `Line ${instruction.line + 1}: ${describeInstruction(instruction)} overlaps ` +
        `line ${covering.line + 1} (${describeInstruction(covering)}) at ${overlap}.`,
      );
    }
    if (!covering || instruction.to > covering.to) covering = instruction;
  }
  return conflicts?.join("\n");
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
  let skipped: string[] | undefined;
  let rejected: string[] | undefined;
  for (let i = first + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line === "summary>") {
      const body = lines.slice(i + 1).join("\n");
      if (body.trim()) {
        if (start < rows.length) summary = body;
        else (skipped ??= []).push(`Line ${i + 1}: skipped summary>: start #${start} is past the last entry.`);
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
      instruction = { op, from, to, line: i };
    } else if (quoted !== undefined) {
      try {
        instruction = { op: "replace", from, to, line: i, text: decodeReplacement(quoted), range: match[3] !== undefined };
      } catch {
        return formatError(i, "The truncate replacement contains an invalid escape or control character.");
      }
    } else if (digits !== undefined) {
      const limit = Number(digits);
      if (!Number.isSafeInteger(limit)) return formatError(i, "The truncate limit must be a nonnegative safe integer.");
      instruction = { op: "truncate", from, to, line: i, limit };
    } else {
      return formatError(i, "truncate requires a nonnegative integer or quoted text.");
    }
    const boundsIssue = rangeIssue(instruction, rows.length - 1);
    if (!boundsIssue && op !== "keep" && protectedCount[to + 1] - protectedCount[from] === to - from + 1) {
      const reason = from === to ? "the entry is protected" : "every entry in the range is protected";
      (rejected ??= []).push(`Line ${i + 1}: ${describeInstruction(instruction)}: ${reason}.`);
      continue;
    }
    const issue = boundsIssue ?? (from < start ? `the target starts before start #${start}` : undefined);
    if (issue) {
      (skipped ??= []).push(`Line ${i + 1}: skipped ${op} ${targetLabel(match[2], match[3])}: ${issue}.`);
    } else {
      candidates.push(instruction);
    }
  }

  candidates.sort((a, b) => a.from - b.from);
  const conflicts = findConflicts(candidates);
  if (conflicts) (rejected ??= []).push(conflicts);
  if (rejected) return { reason: rejected.join("\n"), retry: "format" };
  return { start, instructions: candidates, dropThinkLimit, summary, skipped: skipped?.join("\n") };
}
