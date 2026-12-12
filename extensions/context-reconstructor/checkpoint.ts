/** Store reconstructed messages and their result card in a native Pi compaction entry. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { saveLabels, restoreLabels, type SavedLabel } from "./history-labels.ts";

export const RECORD_TYPE = "context-reconstructor";
export const NOTICE_TYPE = "context-reconstructor:notice";

export interface ResultCard {
  script: string;
  warning?: string;
  kept: number;
  dropped: number;
  truncated: number;
  summaries: number;
  tokensBefore: number;
  tokensAfter: number;
  cacheHitRate?: number;
}

export interface Checkpoint {
  kind: typeof RECORD_TYPE;
  version: 1;
  messages: AgentMessage[];
  labels?: SavedLabel[];
  result: ResultCard;
}

export function checkpoint(messages: AgentMessage[], result: ResultCard): Checkpoint {
  const data: Checkpoint = { kind: RECORD_TYPE, version: 1, messages, labels: saveLabels(messages), result };
  checked.set(data, data);
  return data;
}

const checked = new WeakMap<object, Checkpoint | null>();

function isSavedMessage(message: AgentMessage): boolean {
  if (!message || typeof message !== "object" || typeof message.timestamp !== "number") {
    return false;
  }
  switch (message.role) {
    case "system":
    case "user":
    case "custom":
      return typeof message.content === "string" || Array.isArray(message.content);
    case "assistant":
      return Array.isArray(message.content) && !!message.usage && typeof message.stopReason === "string";
    case "toolResult":
      return Array.isArray(message.content) && typeof message.toolCallId === "string" && typeof message.toolName === "string";
    case "branchSummary":
    case "compactionSummary":
      return typeof message.summary === "string";
    case "bashExecution":
      return typeof message.command === "string" && typeof message.output === "string";
    default:
      return false;
  }
}

export function readCheckpoint(entry: SessionEntry | undefined): Checkpoint | undefined {
  if (entry?.type !== "compaction" || entry.firstKeptEntryId !== entry.id) {
    return;
  }
  const data = entry.details;
  if (!data || typeof data !== "object" || !("kind" in data) || data.kind !== RECORD_TYPE) {
    return;
  }
  const known = checked.get(data);
  if (known !== undefined) {
    return known ?? undefined;
  }
  const record = data as Partial<Checkpoint>;
  const result = record.result;
  if (record.version !== 1 || !Array.isArray(record.messages) || !record.messages.every(isSavedMessage) ||
      !result || typeof result.script !== "string" || !Number.isFinite(result.tokensBefore) ||
      !Number.isFinite(result.tokensAfter) || !Number.isFinite(result.kept) || !Number.isFinite(result.dropped) ||
      !Number.isFinite(result.truncated) || !Number.isFinite(result.summaries) ||
      (result.warning !== undefined && typeof result.warning !== "string")) {
    checked.set(data, null);
    return;
  }
  restoreLabels(record.messages, record.labels);
  checked.set(data, record as Checkpoint);
  return record as Checkpoint;
}

/** Adapt the native checkpoint to Pi's custom entry renderer without another saved entry. */
export function checkpointCard(entry: SessionEntry | undefined): CustomEntry<ResultCard> | undefined {
  if (entry?.type !== "compaction") {
    return;
  }
  const record = readCheckpoint(entry);
  if (record) {
    return { type: "custom", id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp, customType: RECORD_TYPE, data: record.result };
  }
}
