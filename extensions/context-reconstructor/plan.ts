/** Resolve edits, preserve tool exchanges and accept only smaller checkpoints. */

import { checkpoint, type Checkpoint } from "./checkpoint.ts";
import { estimateHistoryTokens, renderHistory, rowHead, rowTokens, type Edit, type HistoryEdits, type Row } from "./history.ts";
import { truncateJson, utf8Prefix } from "./json-shape.ts";
import { parseScript, type PlanRejection } from "./script.ts";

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

function followsCall(row: Row): boolean {
  return row.role === "SYSTEM" || row.message.role === "toolResult";
}

function planToolHistory(
  rows: readonly Row[], targets: readonly number[], edits: ReadonlyMap<number, Edit>, start: number,
  rangeSummaries?: ReadonlyMap<number, string>,
): Set<number> | PlanRejection | undefined {
  let detached: Set<number> | undefined;
  let checkedThrough = 0;
  // Targets are ordered by row, so several edits in the same exchange need only one check.
  for (const target of targets) {
    if (target < checkedThrough) continue;
    let i = target;
    while (i > 0 && followsCall(rows[i])) i--;
    const assistant = rows[i].message;
    if (assistant.role !== "assistant") {
      i = target;
      while (i < rows.length && followsCall(rows[i])) i++;
      checkedThrough = i;
      continue;
    }
    while (i > 0 && rows[i - 1].message === assistant) i--;
    let calls: Map<string, { index: number; result?: number }> | undefined;
    let changedSignedThinking = false;
    let firstSignedThinking = Infinity;
    while (i < rows.length && rows[i].message === assistant) {
      const { block } = rows[i];
      if (block?.type === "toolCall") {
        (calls ??= new Map()).set(block.id, { index: i });
      }
      if (block?.type === "thinking" && block.thinkingSignature) {
        if (edits.has(i)) {
          changedSignedThinking = true;
        } else {
          firstSignedThinking = Math.min(firstSignedThinking, i);
        }
      }
      i++;
    }
    while (i < rows.length && followsCall(rows[i])) {
      const row = rows[i];
      if (calls && row.message.role === "toolResult") {
        const call = calls.get(row.message.toolCallId);
        if (call) call.result = i;
      }
      i++;
    }
    checkedThrough = i;
    if (!calls) continue;

    let earliest = start;
    let protectedIndex: number | undefined;
    const detach = (index: number) => {
      if (rows[index].protected) {
        protectedIndex ??= index;
      }
      earliest = Math.min(earliest, index);
      (detached ??= new Set()).add(index);
    };
    let firstNativeCall = Infinity;
    let lastNativeResult = -1;
    for (const { index, result } of calls.values()) {
      const keepsCall = !edits.has(index);
      const dropsResult = result !== undefined && edits.get(result) === null;
      if (keepsCall && dropsResult) {
        detach(index);
      } else if (!keepsCall && result !== undefined && !dropsResult) {
        detach(result);
      } else if (keepsCall) {
        firstNativeCall = Math.min(firstNativeCall, index);
        lastNativeResult = Math.max(lastNativeResult, result ?? -1);
      }
    }

    // A native batch requires its signed thinking and uninterrupted results.
    // If either changes, replay the surviving pairs as history in the same order.
    const first = Math.min(firstNativeCall, firstSignedThinking);
    let detachBatch = changedSignedThinking;
    for (let j = first; !detachBatch && j < lastNativeResult; j++) {
      const row = rows[j];
      const interrupts = row.role === "SUMMARY" || (row.message.role === "toolResult" && detached?.has(j));
      detachBatch = rangeSummaries?.has(j) === true ||
        (j > firstNativeCall && interrupts === true && edits.get(j) !== null);
    }
    if (detachBatch) {
      for (const { index, result } of calls.values()) {
        if (edits.has(index) || detached?.has(index)) {
          continue;
        }
        detach(index);
        if (result !== undefined) detach(result);
      }
    }

    if (protectedIndex !== undefined) {
      return {
        reason: `This edit would change how protected #${protectedIndex} ${rows[protectedIndex].role} is sent. Keep its tool exchange intact.`,
        retry: true,
      };
    }
    if (earliest < start) {
      return {
        reason: `#${earliest} ${rows[earliest].role} needs to be sent as history, but #${start} start preserves it unchanged. Use #${earliest} start or earlier, or keep the tool exchange intact.`,
        retry: true,
      };
    }
  }
  return detached;
}
