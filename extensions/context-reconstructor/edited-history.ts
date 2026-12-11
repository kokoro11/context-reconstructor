/** Cache the current branch's rendered history for a saved or request-specific prefix. */

import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { indexHistory, readRecord, RECORD_TYPE, renderHistory, type HistoryProjection, type Row, type SessionTail } from "./history.ts";

type Snapshot = {
  head: string | undefined;
  tip: string | undefined;
  raw: AgentMessage[];
  messages: AgentMessage[];
  positions: WeakMap<AgentMessage, number>;
  requestOnly: boolean;
  deferredSummary: boolean;
};

type SnapshotOptions = {
  tip?: string;
  newTailSummary?: boolean;
  request?: AgentMessage[];
};

function revisesPrefix(entry: SessionEntry): boolean {
  return entry.type === "context_edit" || entry.type === "compaction" ||
    (entry.type === "custom" && entry.customType === RECORD_TYPE);
}

function hasDeferredSummary({ entries }: HistoryProjection, raw: readonly AgentMessage[], hasSummary: boolean): boolean {
  let position = raw.length;
  let results: Set<string> | undefined;
  // Only the last unfinished exchange can defer a summary past the end of this snapshot.
  for (let i = entries.length - 1; i >= 0; i--) {
    const { sourceEntry, messages } = entries[i];
    if (!hasSummary && sourceEntry.type === "custom" && sourceEntry.customType === RECORD_TYPE) {
      hasSummary = !!readRecord(sourceEntry.data)?.summary;
    }
    for (let j = messages.length - 1; j >= 0; j--) {
      const message = raw[--position];
      if (message.role === "system" || (message.role === "bashExecution" && message.excludeFromContext)) continue;
      if (message.role === "toolResult") {
        (results ??= new Set()).add(message.toolCallId);
        continue;
      }
      if (!hasSummary || message.role !== "assistant") return false;
      for (let k = 0; k < message.content.length; k++) {
        const block = message.content[k];
        if (block.type === "toolCall" && !results?.has(block.id)) return true;
      }
      return false;
    }
  }
  return false;
}

function append(snapshot: Snapshot, messages: readonly AgentMessage[], from: number, tip: string): boolean {
  if (snapshot.deferredSummary) {
    for (let i = from; i < messages.length; i++) {
      const message = messages[i];
      if (message.role === "bashExecution" && message.excludeFromContext) continue;
      // These still belong ahead of the summary. A new exchange starts after it.
      if (message.role === "system" || message.role === "toolResult") return false;
      snapshot.deferredSummary = false;
      break;
    }
  }
  for (let i = from; i < messages.length; i++) {
    const message = messages[i];
    const position = snapshot.raw.length;
    snapshot.raw.push(message);
    if (message.role === "bashExecution" && message.excludeFromContext) continue;
    snapshot.messages.push(message);
    snapshot.positions.set(message, position);
  }
  snapshot.tip = tip;
  return true;
}

function extendsSnapshot(snapshot: Snapshot, { entries, messages }: HistoryProjection): boolean {
  if (entries[0]?.sourceEntry.id !== snapshot.head) return false;
  let split = entries.length - 1;
  for (; split >= 0; split--) {
    const { sourceEntry } = entries[split];
    if (sourceEntry.id === snapshot.tip) break;
    if (revisesPrefix(sourceEntry)) return false;
  }
  if (split < 0) return false;
  return append(snapshot, messages, snapshot.raw.length, entries[entries.length - 1].sourceEntry.id);
}

/** An exact payload match only decides whether the rendered snapshot is reusable. */
function canReuseRequest(snapshot: Snapshot, manager: SessionTail, request: readonly AgentMessage[]): boolean {
  const leaf = manager.getLeafEntry();
  if (!leaf) return false;
  let entry: SessionEntry | undefined = leaf;
  let tail: SessionEntry[] | undefined;
  while (entry && entry.id !== snapshot.tip) {
    if (revisesPrefix(entry)) return false;
    if (entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary") {
      (tail ??= []).push(entry);
    }
    entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
  }
  if (!entry) return false;

  const { raw } = snapshot;
  if (request.length < raw.length) return false;
  for (let i = 0; i < raw.length; i++) {
    if (!isDeepStrictEqual(raw[i], request[i])) return false;
  }
  let cursor = raw.length;
  let additions: AgentMessage[] | undefined;
  if (tail) {
    for (let i = tail.length - 1; i >= 0; i--) {
      const messages = sessionEntryToContextMessages(tail[i]);
      for (let j = 0; j < messages.length; j++) {
        const message = messages[j];
        if (!isDeepStrictEqual(message, request[cursor++])) return false;
        (additions ??= []).push(message);
      }
    }
  }
  if (cursor !== request.length) return false;
  if (additions && !append(snapshot, additions, 0, leaf.id)) return false;
  snapshot.tip = leaf.id;
  return true;
}

export function createEditedHistory() {
  let snapshot: Snapshot | undefined;

  function remember(
    projection: HistoryProjection,
    messages: AgentMessage[],
    { tip = projection.entries.at(-1)?.sourceEntry.id, newTailSummary = false, request }: SnapshotOptions = {},
  ) {
    let raw: AgentMessage[];
    if (request) {
      // Later request handlers can mutate either view. Preserve their shared message references in the copy.
      ({ raw, messages } = structuredClone({ raw: request, messages }));
    } else {
      raw = projection.messages.slice();
    }
    const positions = new WeakMap<AgentMessage, number>();
    for (let i = 0; i < raw.length; i++) {
      positions.set(raw[i], i);
    }
    if (!request) {
      for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        // New user text and summaries already own their content. Other edited messages can share parts of a saved entry.
        if (message.role !== "user" && !positions.has(message)) {
          messages[i] = structuredClone(message);
        }
      }
    }
    snapshot = {
      head: projection.entries[0]?.sourceEntry.id, tip, raw, messages, positions, requestOnly: request !== undefined,
      deferredSummary: hasDeferredSummary(projection, raw, newTailSummary),
    };
    return messages;
  }

  return {
    clear() {
      snapshot = undefined;
    },
    remember,
    read(projection: HistoryProjection, rows?: readonly Row[]) {
      if (snapshot && !snapshot.requestOnly && extendsSnapshot(snapshot, projection)) return snapshot.messages;
      return remember(projection, renderHistory(rows ?? indexHistory(projection)));
    },
    canReuseRequest(manager: SessionTail, messages: readonly AgentMessage[]) {
      return snapshot !== undefined && canReuseRequest(snapshot, manager, messages);
    },
    request(from: AgentMessage[]) {
      const { messages, positions } = snapshot!;
      const result: AgentMessage[] = [];
      for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        const position = positions.get(message);
        // Pi already copied unchanged messages; edited messages and summaries come from the snapshot.
        result.push(position === undefined ? message : from[position]);
      }
      return result;
    },
  };
}
