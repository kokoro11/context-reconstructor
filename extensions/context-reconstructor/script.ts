/** Parse Edit-Script into disjoint, protected-prefix-aware instructions. */

interface Instruction {
  from: number;
  to: number;
  line: number;
  // Same as a resolved edit, plus numeric truncation. No edit means explicit keep.
  edit?: string | number | null;
  summary?: string;
}

interface Script {
  start: number;
  instructions: Instruction[];
  dropThinkLimit?: number;
  summary?: string;
  skipped?: string;
}

export interface PlanRejection {
  reason: string;
  retry?: true;
}

export const REJECT_MARKER = "<<<fail_current_reconstruct>>>";

const START = /^#(\d+)[ \t]+start$/;
const EDIT = /^#(\d+)(?:[ \t]*~[ \t]*#?(\d+))?[ \t]+(keep|truncate|drop)(?:[ \t]+(?::([^\r\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\d+)))?[ \t]*$/;
const DROP_ALL_THINK = /^drop_all_think[ \t]+(\d+)$/;
const SCRIPT_OPENING = /^(?:#\d|drop_all_think\b|summary>$)/;

export function extractTextScript(text: string): string | undefined {
  const payload = text.trimStart();
  const fenced = /^```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(payload.trimEnd());
  const script = (fenced?.[1] ?? payload).trimStart();
  if (script.includes(REJECT_MARKER)) return script;
  const newline = script.indexOf("\n");
  const firstLine = (newline === -1 ? script : script.slice(0, newline)).trimEnd();
  return SCRIPT_OPENING.test(firstLine) ? script : undefined;
}

function formatError(line: number, message: string): PlanRejection {
  return { reason: `Line ${line + 1}: ${message}`, retry: true };
}

function targetLabel(from: number | string, to: number | string = from): string {
  return from === to ? `#${from}` : `#${from}~${to}`;
}

function decodeQuotedText(literal: string): string {
  const delimiter = literal[0];
  if (delimiter === '"') return JSON.parse(literal) as string;
  // Convert delimiter escapes to JSON while leaving other escapes for JSON to validate.
  const body = literal.slice(1, -1).replace(/\\.|"/g, (token) =>
    token === '"' ? '\\"' : token[1] === delimiter ? delimiter : token,
  );
  return JSON.parse(`"${body}"`) as string;
}

export function parseScript(source: string, rows: readonly { protected: boolean }[]): Script | PlanRejection {
  // Reject the whole draft, even when the marker is in a replacement or summary.
  if (source.includes(REJECT_MARKER)) return { reason: "The model flagged this edit plan for rejection.", retry: true };
  const lines = source.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== "");
  const startMatch = first === -1 ? null : START.exec(lines[first].trim());
  if (!startMatch) return { reason: "The first line must be #N start.", retry: true };
  const start = Number(startMatch[1]);
  if (!Number.isSafeInteger(start) || start > rows.length) {
    return { reason: `The start line must use an index from #0 to #${rows.length}.`, retry: true };
  }

  const instructions: Instruction[] = [];
  let previous: Instruction | undefined;
  let dropThinkLimit: number | undefined;
  let summary: string | undefined;
  let skipped: string[] | undefined;
  let rejected: string[] | undefined;
  for (let i = first + 1; i < lines.length; i++) {
    const line = lines[i].trimStart();
    const command = line.trimEnd();
    if (!command) continue;
    if (command === "summary>") {
      const body = lines.slice(i + 1).join("\n");
      if (body.trim()) {
        if (start < rows.length) summary = body;
        else (skipped ??= []).push(`Line ${i + 1}: skipped summary>: #${start} start is past the last entry.`);
      }
      break;
    }
    const dropThink = DROP_ALL_THINK.exec(command);
    if (dropThink) {
      if (i !== first + 1) return formatError(i, "drop_all_think is optional and may only appear immediately after the start line.");
      const limit = Number(dropThink[1]);
      if (!Number.isSafeInteger(limit)) return formatError(i, "drop_all_think requires a nonnegative safe integer.");
      dropThinkLimit = limit;
      continue;
    }
    // An ambiguous prefix invalidates the script, including its summary.
    if (START.test(command)) return formatError(i, "The edit plan must have exactly one start line.");
    const match = EDIT.exec(line);
    if (!match) return formatError(i, "Expected a valid keep, drop, truncate, drop_all_think, or summary> instruction.");
    const [, firstIndex, lastIndex, op, text, quoted, digits] = match;
    const from = Number(firstIndex);
    const to = Number(lastIndex ?? firstIndex);
    const instruction: Instruction = { from, to, line: i };
    if (op !== "truncate") {
      if (text !== undefined || quoted || digits) {
        return formatError(i, `${op} takes no argument after the operation.`);
      }
      instruction.edit = op === "drop" ? null : undefined;
    } else if (digits) {
      instruction.edit = Number(digits);
      if (!Number.isSafeInteger(instruction.edit)) {
        return formatError(i, "The truncate limit must be a nonnegative safe integer.");
      }
    } else if (text !== undefined || quoted) {
      try {
        const body = text ?? decodeQuotedText(quoted);
        instruction.edit = lastIndex ? null : body;
        instruction.summary = lastIndex ? body : undefined;
      } catch {
        return formatError(i, "The quoted replacement contains an invalid escape or control character.");
      }
    } else {
      return formatError(i, "truncate requires a nonnegative integer, quoted text, or :text.");
    }
    if (from > to) return formatError(i, `${targetLabel(firstIndex, lastIndex)} starts after it ends.`);
    if (previous && from <= previous.to) {
      return formatError(i, `${targetLabel(firstIndex, lastIndex)} must come after ${targetLabel(previous.from, previous.to)} ` +
        `on line ${previous.line + 1}. List targets in ascending order without overlap.`);
    }
    previous = instruction;
    const inBounds = to < rows.length;
    // Targets are disjoint; no row is checked twice.
    let editable = from;
    while (inBounds && op !== "keep" && editable <= to && rows[editable].protected) {
      editable++;
    }
    if (editable > to) {
      const reason = from === to ? "the entry is protected" : "every entry in the range is protected";
      (rejected ??= []).push(`Line ${i + 1}: ${targetLabel(firstIndex, lastIndex)} ${op}: ${reason}.`);
      continue;
    }
    const issue = !inBounds ? `the target is outside the index (#0~${rows.length - 1})`
      : from < start ? `the target is before #${start} start` : undefined;
    if (issue) {
      (skipped ??= []).push(`Line ${i + 1}: skipped ${targetLabel(firstIndex, lastIndex)} ${op}: ${issue}.`);
    } else {
      instructions.push(instruction);
    }
  }

  if (rejected) return { reason: rejected.join("\n"), retry: true };
  return { start, instructions, dropThinkLimit, summary, skipped: skipped?.join("\n") };
}
