/** Parse Edit-Script into disjoint, protected-prefix-aware instructions. */

import { DEFAULT_THINK_TOKENS } from "./prefix.ts";

export interface Instruction {
  op: "keep" | "truncate" | "drop";
  from: number;
  to: number;
  range: boolean;
  text?: string;
  limit?: number;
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
  retry?: "format" | "rewrite";
}

export const REJECT_MARKER = "<<<fail_current_reconstruct>>>";

const INVALID_EDITS = "Skipped invalid, conflicting, or protected edits.";
const START = /^start[ \t]+#(\d+)$/;
const EDIT = /^(keep|truncate|drop)[ \t]+#(\d+)(?:~(\d+))?(?:[ \t]+(?:("(?:[^"\\]|\\.)*")|(\d+)))?$/;
const DROP_ALL_THINK = /^drop_all_think(?:[ \t]+(\d+))?$/;
const SCRIPT_OPENING = /^(?:(?:start|keep|truncate|drop)[ \t]+#\d+|summary>$)/;
const EXTRA_RANGE_HASH = /^(?:keep|truncate|drop)[ \t]+#\d+~#\d+/;

export function extractTextScript(text: string): string | undefined {
  const payload = text.trimStart();
  const fenced = /^```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(payload.trimEnd());
  const script = (fenced?.[1] ?? payload).trimStart();
  if (script.includes(REJECT_MARKER)) return script;
  const newline = script.indexOf("\n");
  const firstLine = (newline === -1 ? script : script.slice(0, newline)).trimEnd();
  return SCRIPT_OPENING.test(firstLine) || DROP_ALL_THINK.test(firstLine) ? script : undefined;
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
    return { reason: `The start line must use an index from #0 to #${rows.length}.` };
  }

  const protectedCount = new Uint32Array(rows.length + 1);
  for (let i = 0; i < rows.length; i++) {
    protectedCount[i + 1] = protectedCount[i] + Number(rows[i].protected);
  }

  const candidates: Instruction[] = [];
  let dropThinkLimit: number | null | undefined;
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
    const dropThink = DROP_ALL_THINK.exec(line);
    if (dropThink) {
      const limit = dropThink[1] === undefined ? DEFAULT_THINK_TOKENS : Number(dropThink[1]);
      if (!Number.isSafeInteger(limit)) skipped ??= INVALID_EDITS;
      else if (dropThinkLimit === undefined || dropThinkLimit === limit) dropThinkLimit = limit;
      else {
        // Conflicting caps leave bulk removal disabled for this script.
        dropThinkLimit = null;
        skipped ??= INVALID_EDITS;
      }
      continue;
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
    const limit = match[5] === undefined ? undefined : Number(match[5]);
    if ((op !== "truncate" && (match[4] !== undefined || limit !== undefined)) ||
        (limit !== undefined && !Number.isSafeInteger(limit))) {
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
    candidates.push({ op, from, to, range: match[3] !== undefined, text, limit });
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
  return { start, instructions, dropThinkLimit: dropThinkLimit ?? undefined, summary, skipped };
}
