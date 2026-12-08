/** Resolve script instructions into sparse edits, keeping tool exchanges replayable. */

import { rowHead, rowTokens, type Edit, type RecordData, type RenderOptions, type Row } from "./history.ts";
import { truncateJson } from "./json-truncate.ts";
import { utf8Prefix } from "./prefix.ts";
import { parseScript, type PlanRejection } from "./script.ts";
import { planToolHistory } from "./tool-history.ts";

const MARKER = "...[TRUNCATED]";

function exceedsThinkLimit(row: Row, limit: number): boolean {
  return row.role === "THINK" && !row.protected && rowTokens(row) > limit;
}

function toolStub(row: Row, bytes: number): string | undefined {
  if (row.block?.type !== "toolCall") return undefined;
  if (!row.edit) return truncateJson(row.block.arguments, bytes);

  // Use the last saved edit rather than bringing discarded argument text back.
  const previous = row.edit.text;
  const start = previous.trimStart()[0];
  if (start !== "{" && start !== "[") return undefined;
  let args: unknown;
  try {
    args = JSON.parse(previous);
  } catch {
    return undefined;
  }
  return truncateJson(args, bytes);
}

function stub(row: Row, bytes: number): string {
  const json = toolStub(row, bytes);
  if (json !== undefined) return json;
  const previous = row.edit?.text;
  // Exclude the old marker before clipping so a second truncation cannot retain half of it.
  const source = previous?.endsWith(MARKER)
    ? previous.slice(0, Math.min(bytes + 1, previous.length - MARKER.length))
    : rowHead(row, bytes + 1);
  return utf8Prefix(source, bytes) + MARKER;
}

export function resolvePlan(
  source: string, rows: readonly Row[],
): { record: RecordData; options: RenderOptions & { changes: ReadonlyMap<string, Edit> } } | PlanRejection {
  const parsed = parseScript(source, rows);
  if ("reason" in parsed) return parsed;
  const { start, instructions, dropThinkLimit, summary, skipped } = parsed;
  const edits = new Map<string, Edit>();
  let rangeSummaries: Map<string, string> | undefined;
  let toolTargets: number[] | undefined;
  let next = start;
  // Edits and range anchors arrive in row order; tool checks can jump from one exchange to the next.
  const editRow = (row: Row, index: number, edit: Edit) => {
    edits.set(row.key, edit);
    const { block } = row;
    if (row.message.role === "toolResult" || block?.type === "toolCall" ||
        (row.message.role === "assistant" && edit?.summary) ||
        (block?.type === "thinking" && block.thinkingSignature && !row.edit)) {
      (toolTargets ??= []).push(index);
    }
  };
  const dropThinkingBefore = (end: number) => {
    if (dropThinkLimit === undefined) return;
    for (let i = next; i < end; i++) {
      const row = rows[i];
      if (exceedsThinkLimit(row, dropThinkLimit)) editRow(row, i, null);
    }
  };
  for (const instruction of instructions) {
    const { op, from, to } = instruction;
    // Apply the bulk limit between explicit ranges. Keep and text replacements
    // take precedence; numeric truncation can lower the limit for its own range.
    dropThinkingBefore(from);
    next = to + 1;
    if (op === "keep") continue;
    for (let i = from; i <= to; i++) {
      const row = rows[i];
      if (row.protected) continue;
      if (op === "drop" || (op === "replace" && instruction.range)) {
        editRow(row, i, null);
      } else if (op === "replace") {
        const { text } = instruction;
        editRow(row, i, row.role === "SUMMARY" ? { text, summary: true } : { text });
      } else if (row.role === "THINK") {
        if (rowTokens(row) > Math.min(instruction.limit, dropThinkLimit ?? instruction.limit)) editRow(row, i, null);
      } else {
        const text = stub(row, instruction.limit);
        editRow(row, i, row.role === "SUMMARY" ? { text, summary: true } : { text });
      }
    }
    if (op === "replace" && instruction.range) {
      const anchor = rows[to];
      (rangeSummaries ??= new Map()).set(anchor.key, instruction.text);
      if (anchor.message.role === "assistant" || anchor.message.role === "toolResult" || anchor.role === "SYSTEM") {
        (toolTargets ??= []).push(to);
      }
    }
  }
  dropThinkingBefore(rows.length);

  if (edits.size || summary) {
    const toolHistory = edits.size && toolTargets ? planToolHistory(rows, toolTargets, edits, start, rangeSummaries) : {};
    if ("reason" in toolHistory) return toolHistory;
    const { detached } = toolHistory;
    return {
      record: {
        version: 1, edits: [...edits], summary, rangeSummaries: rangeSummaries && [...rangeSummaries],
        detached, warning: skipped,
      },
      options: {
        changes: edits, summary, rangeSummaries, detached: detached && new Set(detached),
      },
    };
  }
  if (skipped) return { reason: skipped, retry: true };
  return { reason: "The model chose to keep all entries." };
}
