/** Keep surviving tool history in order and send only complete exchanges as native tools. */

import type { Edit, Row } from "./history.ts";
import type { PlanRejection } from "./script.ts";

export function planToolHistory(
  rows: readonly Row[], edits: ReadonlyMap<string, Edit>, start: number,
): { detached?: string[] } | PlanRejection {
  let keys: string[] | undefined;
  for (let i = 0; i < rows.length;) {
    const assistant = rows[i].message;
    if (assistant.role !== "assistant") {
      i++;
      continue;
    }
    const calls = new Map<string, { index: number; result?: number }>();
    let changedSignedThinking = false;
    while (i < rows.length && rows[i].message === assistant) {
      const { key, block, edit, detached } = rows[i];
      if (block?.type === "toolCall" && !edit && !detached) calls.set(block.id, { index: i });
      if (block?.type === "thinking" && block.thinkingSignature && !edit && edits.has(key)) {
        changedSignedThinking = true;
      }
      i++;
    }
    if (!calls.size) continue;

    while (i < rows.length) {
      const row = rows[i];
      if (row.role === "SYSTEM") {
        i++;
        continue;
      }
      if (row.message.role !== "toolResult") break;
      const call = calls.get(row.message.toolCallId);
      if (call && !row.detached && row.role === "TOOLRESULT") {
        call.result = i;
      }
      i++;
    }

    let detached: Set<number> | undefined;
    const detach = (index: number) => (detached ??= new Set()).add(index);
    let firstNativeCall = -1;
    let lastNativeResult = -1;
    for (const { index, result } of calls.values()) {
      const keepsCall = !edits.has(rows[index].key);
      const edit = result === undefined ? undefined : edits.get(rows[result].key);
      if (keepsCall && (edit === null || edit?.summary)) {
        detach(index);
      } else if (!keepsCall && result !== undefined && edit !== null && !edit?.summary) {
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
      for (let j = firstNativeCall + 1; j < lastNativeResult; j++) {
        const row = rows[j];
        const edit = edits.get(row.key);
        if (edit === null) continue;
        if (row.role === "SUMMARY" || edit?.summary ||
            (row.message.role === "toolResult" && (row.detached || detached?.has(j)))) {
          detachBatch = true;
          break;
        }
      }
    }
    if (detachBatch) {
      for (const { index, result } of calls.values()) {
        if (edits.has(rows[index].key) || detached?.has(index)) continue;
        detach(index);
        if (result !== undefined) detach(result);
      }
    }

    if (!detached) continue;
    let earliest = start;
    for (const index of detached) {
      const row = rows[index];
      if (row.protected) {
        return {
          reason: `This edit would change how protected #${index} ${row.role} is sent. Keep its tool exchange intact.`,
          retry: "rewrite",
        };
      }
      earliest = Math.min(earliest, index);
      (keys ??= []).push(row.key);
    }
    if (earliest < start) {
      return {
        reason: `#${earliest} ${rows[earliest].role} needs to be sent as history, but start #${start} preserves it unchanged. Set start at or before #${earliest}, or keep the tool exchange intact.`,
        retry: "rewrite",
      };
    }
  }
  return { detached: keys };
}
