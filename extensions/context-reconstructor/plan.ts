/** Resolve a script and prepare a checkpoint only if its edits reduce the context. */

import { checkpoint, type Checkpoint } from "./checkpoint.ts";
import { renderHistory, rowHead, rowTokens, type Edit, type HistoryEdits, type Row } from "./history.ts";
import { truncateJson } from "./json-truncate.ts";
import { utf8Prefix } from "./prefix.ts";
import { parseScript, type PlanRejection } from "./script.ts";
import { estimateHistoryTokens } from "./token-size.ts";
import { planToolHistory } from "./tool-history.ts";

const MARKER = "...[TRUNCATED]";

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

type ResolvedPlan = HistoryEdits & { warning?: string };

export function resolvePlan(source: string, rows: readonly Row[]): ResolvedPlan | PlanRejection {
  const parsed = parseScript(source, rows);
  if ("reason" in parsed) return parsed;
  const { start, instructions, dropThinkLimit, summary, skipped } = parsed;
  const changes = new Map<number, Edit>();
  let rangeSummaries: Map<number, string> | undefined;
  let toolTargets: number[] | undefined;
  let next = start;
  // Edits and range anchors arrive in row order; tool checks can jump from one exchange to the next.
  const editRow = (index: number, edit: Edit) => {
    changes.set(index, edit);
    const { message, block } = rows[index];
    if (message.role === "toolResult" || block?.type === "toolCall" ||
        (block?.type === "thinking" && block.thinkingSignature)) {
      (toolTargets ??= []).push(index);
    }
  };
  const dropThinkingBefore = (end: number) => {
    if (dropThinkLimit === undefined) return;
    for (let i = next; i < end; i++) {
      const row = rows[i];
      if (row.role === "THINK" && !row.protected && rowTokens(row) > dropThinkLimit) {
        editRow(i, null);
      }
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
      if (op === "drop") {
        editRow(i, null);
      } else if (op === "replace") {
        editRow(i, instruction.range ? null : instruction.text);
      } else if (row.role === "THINK") {
        if (rowTokens(row) > Math.min(instruction.limit, dropThinkLimit ?? Infinity)) {
          editRow(i, null);
        }
      } else {
        editRow(i, stub(row, instruction.limit));
      }
    }
    if (op === "replace" && instruction.range) {
      const anchor = rows[to];
      (rangeSummaries ??= new Map()).set(to, instruction.text);
      if (anchor.message.role === "assistant" || anchor.message.role === "toolResult" || anchor.role === "SYSTEM") {
        (toolTargets ??= []).push(to);
      }
    }
  }
  dropThinkingBefore(rows.length);

  if (!changes.size && !summary) {
    return skipped ? { reason: skipped, retry: true } : { reason: "The model chose to keep all entries." };
  }
  const detached = toolTargets && planToolHistory(rows, toolTargets, changes, start, rangeSummaries);
  if (detached && "reason" in detached) {
    return detached;
  }
  return { changes, summary, rangeSummaries, detached, warning: skipped };
}

export function evaluatePlan(
  script: string, rows: readonly Row[], tokensBefore: number, cacheRead: number,
): Checkpoint | PlanRejection {
  const plan = resolvePlan(script, rows);
  if ("reason" in plan) {
    return plan;
  }
  const messages = renderHistory(rows, plan);
  const tokensAfter = estimateHistoryTokens(messages, rows, plan.changes);
  if (tokensAfter >= tokensBefore) {
    return { reason: "The edit plan would not reduce the context size.", retry: true };
  }

  let dropped = 0;
  let summaries = (plan.rangeSummaries?.size ?? 0) + Number(plan.summary !== undefined);
  for (const [index, edit] of plan.changes) {
    if (edit === null) {
      dropped++;
    } else if (rows[index].role === "SUMMARY") {
      summaries++;
    }
  }
  return checkpoint(messages, {
    script, warning: plan.warning, dropped, summaries,
    kept: rows.length - plan.changes.size, truncated: plan.changes.size - dropped,
    tokensBefore, tokensAfter, cacheHitRate: cacheRead / tokensBefore,
  });
}
