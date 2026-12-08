/** Reuse the current branch's rendered history until the saved prefix changes. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { indexHistory, RECORD_TYPE, renderHistory, type HistoryProjection, type Row } from "./history.ts";

type Snapshot = {
  head: string | undefined;
  tip: string | undefined;
  rawCount: number;
  messages: AgentMessage[];
  positions: WeakMap<AgentMessage, number>;
};

function extendsSnapshot(snapshot: Snapshot, { entries }: HistoryProjection): boolean {
  if (entries[0]?.sourceEntry.id !== snapshot.head) return false;
  let split = entries.length - 1;
  for (; split >= 0; split--) {
    const { sourceEntry } = entries[split];
    if (sourceEntry.id === snapshot.tip) break;
    if (sourceEntry.type === "context_edit" || sourceEntry.type === "compaction" ||
        (sourceEntry.type === "custom" && sourceEntry.customType === RECORD_TYPE)) return false;
  }
  if (split < 0) return false;

  let position = snapshot.rawCount;
  let first = true;
  for (let i = split + 1; i < entries.length; i++) {
    const { messages } = entries[i];
    for (let j = 0; j < messages.length; j++, position++) {
      const message = messages[j];
      if (message.role === "bashExecution" && message.excludeFromContext) continue;
      if (first) {
        // A system message or tool result can move a summary deferred at an unfinished exchange.
        if (message.role === "system" || message.role === "toolResult") return false;
        first = false;
      }
      snapshot.messages.push(message);
      snapshot.positions.set(message, position);
    }
  }
  snapshot.tip = entries[entries.length - 1].sourceEntry.id;
  snapshot.rawCount = position;
  return true;
}

export function createEditedHistory() {
  let snapshot: Snapshot | undefined;

  function remember(projection: HistoryProjection, messages: AgentMessage[], tip = projection.entries.at(-1)?.sourceEntry.id) {
    const positions = new WeakMap<AgentMessage, number>();
    for (let i = 0; i < projection.messages.length; i++) {
      positions.set(projection.messages[i], i);
    }
    snapshot = {
      head: projection.entries[0]?.sourceEntry.id, tip, rawCount: projection.messages.length, messages, positions,
    };
    return messages;
  }

  return {
    clear() {
      snapshot = undefined;
    },
    remember,
    read(projection: HistoryProjection, rows?: readonly Row[]) {
      if (snapshot && extendsSnapshot(snapshot, projection)) return snapshot.messages;
      return remember(projection, renderHistory(rows ?? indexHistory(projection)));
    },
    request(from: AgentMessage[]) {
      const { messages, positions } = snapshot!;
      const result: AgentMessage[] = [];
      for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        const position = positions.get(message);
        // Pi already copied the raw messages for this request. Isolate only the edited or inserted ones.
        result.push(position === undefined ? structuredClone(message) : from[position]);
      }
      return result;
    },
  };
}
