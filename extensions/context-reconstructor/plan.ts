/** Resolve script instructions into sparse edits, keeping tool exchanges replayable. */

import { rowHead, rowTokens, type Edit, type RenderOptions, type Row } from "./history.ts";
import { truncateJson } from "./json-truncate.ts";
import { utf8Prefix } from "./prefix.ts";
import { parseScript, type PlanRejection } from "./script.ts";
import { planToolHistory } from "./tool-history.ts";

const MARKER = "...[TRUNCATED]";

function exceedsThinkLimit(row: Row, limit: number): boolean {
  return row.role === "THINK" && !row.protected && rowTokens(row) > limit;
}

function toolStub(row: Row, bytes: number): string | undefined {
  if (row.block?.type === "toolCall") return truncateJson(row.block.arguments, bytes);
  if (row.role !== "TOOLCALL") return undefined;

  const previous = rowHead(row, Infinity);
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
  // Look past the budget so a previous truncation marker is removed as a whole.
  const head = rowHead(row, bytes + MARKER.length + 1);
  const source = head.endsWith(MARKER) ? head.slice(0, -MARKER.length) : head;
  return utf8Prefix(source, bytes) + MARKER;
}

export function resolvePlan(
  source: string, rows: readonly Row[],
): { options: RenderOptions & { changes: ReadonlyMap<string, Edit> }; warning?: string } | PlanRejection {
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
        (block?.type === "thinking" && block.thinkingSignature)) {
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
    return {
      warning: skipped,
      options: { changes: edits, summary, rangeSummaries, detached: toolHistory.detached },
    };
  }
  if (skipped) return { reason: skipped, retry: true };
  return { reason: "The model chose to keep all entries." };
}
