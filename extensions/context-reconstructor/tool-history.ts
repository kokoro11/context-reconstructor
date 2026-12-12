/** Keep surviving tool history in order and send only complete exchanges as native tools. */

import type { Edit, Row } from "./history.ts";
import type { PlanRejection } from "./script.ts";

function followsCall(row: Row): boolean {
  return row.role === "SYSTEM" || row.message.role === "toolResult";
}

export function planToolHistory(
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
    let firstSignedThinking = -1;
    while (i < rows.length && rows[i].message === assistant) {
      const { block } = rows[i];
      if (block?.type === "toolCall") {
        (calls ??= new Map()).set(block.id, { index: i });
      }
      if (block?.type === "thinking" && block.thinkingSignature) {
        if (edits.has(i)) {
          changedSignedThinking = true;
        } else if (firstSignedThinking === -1) {
          firstSignedThinking = i;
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
    let firstNativeCall = -1;
    let lastNativeResult = -1;
    for (const { index, result } of calls.values()) {
      const keepsCall = !edits.has(index);
      const dropsResult = result !== undefined && edits.get(result) === null;
      if (keepsCall && dropsResult) {
        detach(index);
      } else if (!keepsCall && result !== undefined && !dropsResult) {
        detach(result);
      } else if (keepsCall) {
        if (firstNativeCall === -1) firstNativeCall = index;
        if (result !== undefined) lastNativeResult = Math.max(lastNativeResult, result);
      }
    }

    // A native batch requires its signed thinking and uninterrupted results.
    // If either changes, replay the surviving pairs as history in the same order.
    let detachBatch = changedSignedThinking;
    if (!detachBatch && firstNativeCall !== -1) {
      const first = firstSignedThinking === -1 ? firstNativeCall : Math.min(firstNativeCall, firstSignedThinking);
      for (let j = first; j < lastNativeResult; j++) {
        const row = rows[j];
        if (rangeSummaries?.has(j)) {
          detachBatch = true;
          break;
        }
        if (j <= firstNativeCall || edits.get(j) === null) {
          continue;
        }
        if (row.role === "SUMMARY" || (row.message.role === "toolResult" && detached?.has(j))) {
          detachBatch = true;
          break;
        }
      }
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
