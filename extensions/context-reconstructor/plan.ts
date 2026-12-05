/** Resolve script instructions into sparse edits, keeping tool exchanges replayable. */

import { rowHead, rowTokens, type Edit, type RecordData, type Row } from "./history.ts";
import { utf8Prefix } from "./prefix.ts";
import { parseScript, type PlanRejection } from "./script.ts";
import { toolSpans } from "./tool-spans.ts";

const MARKER = "...[TRUNCATED]";

function exceedsThinkLimit(row: Row, limit: number): boolean {
  return row.role === "THINK" && !row.protected && rowTokens(row) > limit;
}

function stub(row: Row, bytes: number): string {
  const previous = row.edit?.text;
  // Exclude the old marker before clipping so a second truncation cannot retain half of it.
  const source = previous?.endsWith(MARKER)
    ? previous.slice(0, Math.min(bytes + 1, previous.length - MARKER.length))
    : rowHead(row, bytes + 1);
  return utf8Prefix(source, bytes) + MARKER;
}

function rangeLabel(from: number, to: number): string {
  return from === to ? `#${from}` : `#${from}~${to}`;
}

export function resolvePlan(
  source: string, rows: readonly Row[],
): { record: RecordData } | PlanRejection {
  const parsed = parseScript(source, rows);
  if ("reason" in parsed) return parsed;
  const { start, instructions, dropThinkLimit, summary, skipped } = parsed;
  const edits = new Map<string, Edit>();
  let next = start;
  const dropThinkingBefore = (end: number) => {
    if (dropThinkLimit === undefined) return;
    for (let i = next; i < end; i++) {
      const row = rows[i];
      if (exceedsThinkLimit(row, dropThinkLimit)) edits.set(row.key, null);
    }
  };
  for (const instruction of instructions) {
    const { op, from, to } = instruction;
    // Apply the bulk limit between explicit ranges. Keep and quoted replacements
    // take precedence; numeric truncation can lower the limit for its own range.
    dropThinkingBefore(from);
    next = to + 1;
    if (op === "keep") continue;
    for (let i = from; i <= to; i++) {
      const row = rows[i];
      if (op === "drop" || (op === "replace" && i !== from)) {
        edits.set(row.key, null);
      } else if (op === "replace") {
        const { text, range } = instruction;
        edits.set(row.key, range || row.role === "SUMMARY" || row.role === "THINK" ? { text, summary: true } : { text });
      } else if (row.role === "THINK") {
        if (rowTokens(row) > Math.min(instruction.limit, dropThinkLimit ?? instruction.limit)) edits.set(row.key, null);
      } else {
        const text = stub(row, instruction.limit);
        edits.set(row.key, row.role === "SUMMARY" ? { text, summary: true } : { text });
      }
    }
  }
  dropThinkingBefore(rows.length);

  let detached: string[] | undefined;
  let warning: string | undefined;
  if (edits.size) {
    // A range is atomic, even if it touches several tool batches. Roll back the
    // connected group of ranges and batches when any exchange would be broken.
    const spans = toolSpans(rows, edits, start);
    for (const { op, from, to } of instructions) {
      if (op !== "keep") spans.push({ from, to });
    }
    spans.sort((a, b) => a.from - b.from);
    for (let i = 0; i < spans.length;) {
      const first = i;
      const { from } = spans[i];
      let { to, issue } = spans[i++];
      while (i < spans.length && spans[i].from <= to) {
        const span = spans[i++];
        to = Math.max(to, span.to);
        issue ??= span.issue;
      }
      if (issue) {
        for (let j = from; j <= to; j++) {
          const row = rows[j];
          if (dropThinkLimit !== undefined && edits.get(row.key) === null && exceedsThinkLimit(row, dropThinkLimit)) {
            return {
              reason: `drop_all_think would break a tool exchange: ${issue} Alternatively, keep the affected THINK block or raise the limit.`,
              retry: "rewrite",
            };
          }
          edits.delete(row.key);
        }
        const kept = `Kept ${rangeLabel(from, to)}: ${issue}`;
        warning = warning ? `${warning}\n${kept}` : kept;
      } else {
        for (let j = first; j < i; j++) {
          const indices = spans[j].detached;
          if (indices) for (const index of indices) (detached ??= []).push(rows[index].key);
        }
      }
    }
  }
  if (edits.size || summary) {
    if (skipped) warning = warning ? `${skipped}\n${warning}` : skipped;
    return { record: { version: 1, edits: [...edits], summary, detached, warning } };
  }
  if (warning) return { reason: `Skipped changes that would break a tool exchange.\n${warning}`, retry: "rewrite" };
  if (skipped) return { reason: skipped, retry: "rewrite" };
  return { reason: "The model chose to keep all entries." };
}
