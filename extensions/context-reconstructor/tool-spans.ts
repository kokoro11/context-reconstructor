/** Keep surviving tool history in order and send only complete exchanges as native tools. */

import type { Edit, Row } from "./history.ts";

export interface Span {
  from: number;
  to: number;
  issue?: string;
  detached?: Set<number>;
}

export function toolSpans(rows: readonly Row[], edits: ReadonlyMap<string, Edit>, start: number): Span[] {
  const spans: Span[] = [];
  for (let i = 0; i < rows.length;) {
    const assistant = rows[i].message;
    if (assistant.role !== "assistant") {
      i++;
      continue;
    }
    const from = i;
    const calls = new Map<string, { index: number; result?: number }>();
    let changedSignedThinking = -1;
    while (i < rows.length && rows[i].message === assistant) {
      const { key, block, edit, detached } = rows[i];
      if (block?.type === "toolCall" && !edit && !detached) calls.set(block.id, { index: i });
      if (block?.type === "thinking" && block.thinkingSignature && !edit && edits.has(key)) {
        changedSignedThinking = i;
      }
      i++;
    }
    if (!calls.size) continue;

    let to = i - 1;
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
        to = i;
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

    // If a historical result or summary would split a parallel batch, send the
    // remaining pairs as history too. This keeps their content and order intact.
    if (firstNativeCall !== -1) {
      for (let j = firstNativeCall + 1; j < lastNativeResult; j++) {
        const row = rows[j];
        const edit = edits.get(row.key);
        if (edit === null) continue;
        if (row.role === "SUMMARY" || edit?.summary ||
            (row.message.role === "toolResult" && (row.detached || detached?.has(j)))) {
          for (const { index, result } of calls.values()) {
            if (edits.has(rows[index].key) || detached?.has(index)) continue;
            detach(index);
            if (result !== undefined) detach(result);
          }
          firstNativeCall = -1;
          break;
        }
      }
    }

    let issue: string | undefined;
    if (firstNativeCall !== -1 && changedSignedThinking !== -1) {
      issue = `signed THINK #${changedSignedThinking} is required by TOOLCALL #${firstNativeCall}.`;
    } else if (detached) {
      for (const index of detached) {
        if (index < start || rows[index].protected) {
          issue = `#${index} ${rows[index].role} would need to be sent as history. Set start at or before #${index} if it is editable.`;
          break;
        }
      }
    }
    spans.push({ from, to, issue, detached });
  }
  return spans;
}
