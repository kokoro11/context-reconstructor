/** Resolve script instructions into sparse edits, keeping tool exchanges replayable. */

import { rowHead, rowTokens, type Edit, type ReconstructionStats, type RecordData, type Row } from "./history.ts";
import { measureReconstruction } from "./metrics.ts";
import { utf8Prefix } from "./prefix.ts";
import { parseScript, type PlanRejection } from "./script.ts";
import { planToolHistory } from "./tool-history.ts";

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

export function resolvePlan(
  source: string, rows: readonly Row[], originalEstimate?: number,
): { record: RecordData & { stats: ReconstructionStats } } | PlanRejection {
  const parsed = parseScript(source, rows);
  if ("reason" in parsed) return parsed;
  const { start, instructions, dropThinkLimit, summary, skipped } = parsed;
  const edits = new Map<string, Edit>();
  let rangeSummaries: Map<string, string> | undefined;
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
    // Apply the bulk limit between explicit ranges. Keep and text replacements
    // take precedence; numeric truncation can lower the limit for its own range.
    dropThinkingBefore(from);
    next = to + 1;
    if (op === "keep") continue;
    if (op === "replace" && instruction.range) {
      (rangeSummaries ??= new Map()).set(rows[to].key, instruction.text);
    }
    for (let i = from; i <= to; i++) {
      const row = rows[i];
      if (row.protected) continue;
      if (op === "drop" || (op === "replace" && instruction.range)) {
        edits.set(row.key, null);
      } else if (op === "replace") {
        const { text } = instruction;
        edits.set(row.key, row.role === "SUMMARY" ? { text, summary: true } : { text });
      } else if (row.role === "THINK") {
        if (rowTokens(row) > Math.min(instruction.limit, dropThinkLimit ?? instruction.limit)) edits.set(row.key, null);
      } else {
        const text = stub(row, instruction.limit);
        edits.set(row.key, row.role === "SUMMARY" ? { text, summary: true } : { text });
      }
    }
  }
  dropThinkingBefore(rows.length);

  if (edits.size || summary) {
    const toolHistory = edits.size ? planToolHistory(rows, edits, start, rangeSummaries) : {};
    if ("reason" in toolHistory) return toolHistory;
    const { detached } = toolHistory;
    const stats = measureReconstruction(rows, {
      changes: edits, summary, rangeSummaries, detached: detached && new Set(detached),
    }, originalEstimate);
    return {
      record: {
        version: 1, edits: [...edits], summary, rangeSummaries: rangeSummaries && [...rangeSummaries],
        detached, warning: skipped, stats,
      },
    };
  }
  if (skipped) return { reason: skipped, retry: true };
  return { reason: "The model chose to keep all entries." };
}
