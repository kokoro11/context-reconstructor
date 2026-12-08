/** Read the current token baseline from recent session entries without projecting the branch. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateContextTokens, sessionEntryToContextMessages, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readRecord, RECORD_TYPE } from "./history.ts";
import { messageTokens } from "./token-size.ts";

export type SessionTail = Pick<ExtensionContext["sessionManager"], "getLeafEntry" | "getEntry">;

type ContextMessages = readonly AgentMessage[] | (() => readonly AgentMessage[]);

export function checkpointTokens(manager: SessionTail): number | null {
  // For display, show the saved estimate until a newer reply reports usage.
  return readTokens(manager, undefined, false);
}

export function sessionTokens(
  manager: SessionTail, messages: ContextMessages, edited: boolean,
): number | null {
  return readTokens(manager, messages, edited);
}

function readTokens(
  manager: SessionTail, messages: ContextMessages | undefined, edited: boolean,
): number | null {
  let trailing = 0;
  for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
    if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "assistant" && message.usage && message.stopReason !== "error" && message.stopReason !== "aborted") {
        const actual = calculateContextTokens(message.usage);
        if (actual > 0) return messages ? actual + trailing : null;
      }
    } else if (entry.type === "custom" && entry.customType === RECORD_TYPE) {
      const record = readRecord(entry.data);
      if (record) return record.stats ? record.stats.tokensAfter + trailing : null;
    } else if (entry.type === "compaction") {
      return null;
    } else if (entry.type === "context_edit") {
      // A native edit invalidates both older provider usage and any reconstruction checkpoint.
      if (edited || !messages) return null;
      const current = typeof messages === "function" ? messages() : messages;
      let tokens = 0;
      for (let i = 0; i < current.length; i++) {
        tokens += messageTokens(current[i]);
      }
      return tokens;
    } else if (entry.type !== "custom_message" && entry.type !== "branch_summary") {
      continue;
    }
    if (!messages) continue;
    const added = sessionEntryToContextMessages(entry);
    for (let i = 0; i < added.length; i++) {
      trailing += messageTokens(added[i]);
    }
  }
  return messages ? trailing : null;
}
