/** Resolve script instructions into sparse edits, keeping tool exchanges replayable. */

import { rowHead, type Edit, type RecordData, type Row } from "./history.ts";
import { parseScript } from "./script.ts";

const STUB_LENGTH = 160;
const MARKER = "...[TRUNCATED]";

function stub(row: Row): string {
  const source = rowHead(row, STUB_LENGTH + 1);
  const head = source.endsWith(MARKER) ? source.slice(0, -MARKER.length) : source;
  // Avoid bisecting a surrogate pair at the cut.
  const end = /[\uD800-\uDBFF]/.test(head.charAt(STUB_LENGTH - 1)) ? STUB_LENGTH - 1 : STUB_LENGTH;
  return head.slice(0, end) + MARKER;
}

interface Span {
  from: number;
  to: number;
  invalid: boolean;
}

function toolSpans(rows: readonly Row[], edits: ReadonlyMap<string, Edit>): Span[] {
  const spans: Span[] = [];
  for (let i = 0; i < rows.length;) {
    const assistant = rows[i].message;
    if (assistant.role !== "assistant") {
      i++;
      continue;
    }
    const from = i;
    const calls = new Map<string, Row>();
    let firstNativeCall = -1;
    let signedThinkingChanged = false;
    while (i < rows.length && rows[i].message === assistant) {
      const row = rows[i];
      const block = row.block;
      if (block?.type === "toolCall" && !row.edit) {
        calls.set(block.id, row);
        if (firstNativeCall === -1 && !edits.has(row.key)) firstNativeCall = i;
      }
      if (block?.type === "thinking" && block.thinkingSignature && !row.edit && edits.has(row.key)) {
        signedThinkingChanged = true;
      }
      i++;
    }
    if (!calls.size) continue;

    let invalid = firstNativeCall !== -1 && signedThinkingChanged;
    let lastNativeResult = -1;
    let end = i - 1;
    while (i < rows.length) {
      const result = rows[i];
      if (result.role === "SYSTEM") {
        i++;
        continue;
      }
      if (result.role !== "TOOLRESULT" || result.message.role !== "toolResult") break;
      const call = calls.get(result.message.toolCallId);
      if (call) {
        const keepCall = !edits.has(call.key);
        const edit = edits.get(result.key);
        if ((keepCall && (edit === null || edit?.summary)) || (!keepCall && edit === undefined)) invalid = true;
        if (keepCall) lastNativeResult = i;
        end = i;
      }
      i++;
    }
    // Pi sends summaries and detached result text as user messages. Either
    // would close this assistant turn before its remaining native results.
    if (firstNativeCall !== -1) {
      for (let j = firstNativeCall + 1; j < lastNativeResult; j++) {
        const row = rows[j];
        const edit = edits.get(row.key);
        if (!edit) continue;
        const call = row.message.role === "toolResult" ? calls.get(row.message.toolCallId) : undefined;
        if (edit.summary || (call && edits.has(call.key))) invalid = true;
      }
    }
    spans.push({ from, to: end, invalid });
  }
  return spans;
}

export function resolvePlan(
  source: string, rows: readonly Row[],
): { record: RecordData } | { reason: string; repair?: true } {
  const parsed = parseScript(source, rows);
  if ("reason" in parsed) return parsed;
  const { instructions, summary, skipped } = parsed;
  const edits = new Map<string, Edit>();
  let reverted = false;
  for (const { op, from, to, range, text } of instructions) {
    for (let i = from; i <= to; i++) {
      const row = rows[i];
      if (op === "drop" || (text !== undefined && i !== from)) {
        edits.set(row.key, null);
      } else {
        const replacement = text ?? stub(row);
        edits.set(row.key, (text !== undefined && range) || row.role === "SUMMARY"
          ? { text: replacement, summary: true }
          : { text: replacement });
      }
    }
  }

  if (edits.size) {
    // A range is atomic, even if it touches several tool batches. Roll back the
    // connected group of ranges and batches when any exchange would be broken.
    const spans = toolSpans(rows, edits);
    for (const { from, to } of instructions) spans.push({ from, to, invalid: false });
    spans.sort((a, b) => a.from - b.from);
    for (let i = 0; i < spans.length;) {
      const { from } = spans[i];
      let { to, invalid } = spans[i++];
      while (i < spans.length && spans[i].from <= to) {
        to = Math.max(to, spans[i].to);
        if (spans[i++].invalid) invalid = true;
      }
      if (invalid) {
        for (let j = from; j <= to; j++) if (edits.delete(rows[j].key)) reverted = true;
      }
    }
  }
  if (edits.size || summary) return { record: { version: 1, edits: [...edits], summary } };
  if (reverted) return { reason: "Skipped changes that would break a tool exchange." };
  if (skipped) return { reason: skipped };
  return { reason: "The model chose to keep all entries." };
}
