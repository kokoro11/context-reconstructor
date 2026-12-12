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

type ResolvedPlan = HistoryEdits & { warning?: string; dropped: number; summaries: number };

export function resolvePlan(source: string, rows: readonly Row[]): ResolvedPlan | PlanRejection {
  const parsed = parseScript(source, rows);
  if ("reason" in parsed) return parsed;
  const { start, instructions, dropThinkLimit, summary, skipped } = parsed;
  const changes = new Map<number, Edit>();
  let rangeSummaries: Map<number, string> | undefined;
  let toolTargets: number[] | undefined;
  let dropped = 0;
  let summaries = Number(summary !== undefined);
  let next = 0;
  for (let i = start; i < rows.length; i++) {
    const instruction = instructions[next];
    // Without a bulk thinking limit, jump straight to the next target.
    if (dropThinkLimit === undefined) {
      if (!instruction) {
        break;
      }
      i = Math.max(i, instruction.from);
    }
    const row = rows[i];
    const { role, message, block } = row;
    const end = instruction?.to === i;
    const insert = end ? instruction.summary : undefined;
    next += Number(end);
    if (insert !== undefined) {
      (rangeSummaries ??= new Map()).set(i, insert);
      summaries++;
    }
    let edit = instruction && i >= instruction.from ? instruction.edit : role === "THINK" ? dropThinkLimit : undefined;
    if (!row.protected && edit !== undefined) {
      if (typeof edit === "number") {
        if (role === "THINK" && rowTokens(row) <= Math.min(edit, dropThinkLimit ?? Infinity)) {
          continue;
        }
        edit = role === "THINK" ? null : stub(row, edit);
      }
      changes.set(i, edit);
      dropped += Number(edit === null);
      summaries += Number(role === "SUMMARY" && edit !== null);
    } else if (insert === undefined) {
      continue;
    }
    if (message.role === "toolResult" || block?.type === "toolCall" || (block?.type === "thinking" && block.thinkingSignature) ||
        (insert !== undefined && (message.role === "assistant" || role === "SYSTEM"))) {
      (toolTargets ??= []).push(i);
    }
  }

  if (!changes.size && !summary) {
    return skipped ? { reason: skipped, retry: true } : { reason: "The model chose to keep all entries." };
  }
  const detached = toolTargets && planToolHistory(rows, toolTargets, changes, start, rangeSummaries);
  if (detached && "reason" in detached) {
    return detached;
  }
  return { changes, summary, rangeSummaries, detached, warning: skipped, dropped, summaries };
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

  const { warning, dropped, summaries } = plan;
  return checkpoint(messages, {
    script, warning, dropped, summaries,
    kept: rows.length - plan.changes.size, truncated: plan.changes.size - dropped,
    tokensBefore, tokensAfter, cacheHitRate: cacheRead / tokensBefore,
  });
}
