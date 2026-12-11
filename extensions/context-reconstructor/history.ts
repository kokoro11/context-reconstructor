/** Map indexed history, branch-local edit records, and native Pi messages onto each other. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import {
  calculateContextTokens, sessionEntryToContextMessages, type ExtensionContext, type SessionEntry, type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { historyText, toolResultHistory } from "./history-markup.ts";
import { jsonLength, jsonPrefix } from "./json-shape.ts";
import { messageTokens } from "./token-size.ts";

export const RECORD_TYPE = "context-reconstructor";
type AssistantBlock = AssistantMessage["content"][number];
type ThinkingBlock = Extract<AssistantBlock, { type: "thinking" }>;
type Role = "SYSTEM" | "USER" | "ASSISTANT" | "THINK" | "TOOLCALL" | "TOOLRESULT" | "SUMMARY" | "BASH" | "CUSTOM";
export type Edit = { text: string; summary?: true } | null;

export interface ReconstructionStats {
  kept: number;
  tokensBefore: number | null;
  tokensAfter: number;
  /** Planning cache reads divided by the pre-reconstruction context size. */
  cacheHitRate?: number;
}

export interface RecordData {
  version: 1;
  edits: [key: string, edit: Edit][];
  summary?: string;
  /** Range summaries are inserted after the named row, even when that row is dropped. */
  rangeSummaries?: [after: string, text: string][];
  /** The model's proposal, shown in chat and never replayed as context. */
  script?: string;
  /** Tool entries replayed as history, with their original payloads intact. */
  detached?: string[];
  /** Explains skipped instructions when the rest of the plan applies. */
  warning?: string;
  /** Snapshot shown in the result card, independent of later edits. */
  stats?: ReconstructionStats;
}

export interface Row {
  key: string;
  role: Role;
  protected: boolean;
  message: AgentMessage;
  block?: AssistantBlock;
  edit?: NonNullable<Edit>;
  detached?: boolean;
  reasoningTokens?: number;
}

const REDACTED_PLACEHOLDER = "[Reasoning redacted]";
const checkedRecords = new WeakMap<object, RecordData | null>();

const ROLES = {
  system: "SYSTEM",
  user: "USER",
  assistant: "ASSISTANT",
  toolResult: "TOOLRESULT",
  branchSummary: "SUMMARY",
  compactionSummary: "SUMMARY",
  bashExecution: "BASH",
  custom: "CUSTOM",
} as const satisfies Record<string, Role>;

function isEdit(value: unknown): value is Edit {
  return value === null || (typeof value === "object" && value !== null &&
    "text" in value && typeof value.text === "string" &&
    (!("summary" in value) || value.summary === true));
}

export function readRecord(value: unknown): RecordData | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const checked = checkedRecords.get(value);
  if (checked !== undefined) return checked ?? undefined;
  // Saved entry data is append-only. Let the check expire with the entry object.
  const record = validateRecord(value);
  checkedRecords.set(value, record ?? null);
  return record;
}

function validateRecord(value: object): RecordData | undefined {
  const record = value as Partial<RecordData>;
  if (record.version !== 1 || !Array.isArray(record.edits) ||
      (record.summary !== undefined && typeof record.summary !== "string") ||
      (record.rangeSummaries !== undefined && (!Array.isArray(record.rangeSummaries) ||
        !record.rangeSummaries.every((entry) => Array.isArray(entry) &&
          typeof entry[0] === "string" && typeof entry[1] === "string"))) ||
      (record.warning !== undefined && typeof record.warning !== "string") ||
      (record.detached !== undefined && (!Array.isArray(record.detached) ||
        !record.detached.every((key) => typeof key === "string"))) ||
      !record.edits.every((edit) => Array.isArray(edit) && typeof edit[0] === "string" && isEdit(edit[1]))) {
    return undefined;
  }
  return record as RecordData;
}

export type SessionTail = Pick<ExtensionContext["sessionManager"], "getLeafEntry" | "getEntry">;

/** A model count, an edit checkpoint, or a native change that invalidates both. */
function contextBaseline(entry: SessionEntry): number | RecordData | null | undefined {
  if (entry.type === "message") {
    const message = entry.message;
    if (message.role === "assistant" && message.usage && message.stopReason !== "error" && message.stopReason !== "aborted") {
      const tokens = calculateContextTokens(message.usage);
      if (tokens > 0) return tokens;
    }
  } else if (entry.type === "custom" && entry.customType === RECORD_TYPE) {
    return readRecord(entry.data);
  } else if (entry.type === "compaction" || entry.type === "context_edit") {
    return null;
  }
}

export function awaitingContextUsage(manager: SessionTail): boolean {
  for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
    const baseline = contextBaseline(entry);
    if (baseline !== undefined) return baseline !== null && typeof baseline !== "number";
  }
  return false;
}

export function sessionTokens(
  manager: SessionTail, messages: readonly AgentMessage[] | (() => readonly AgentMessage[]), edited: boolean,
): number | null {
  let trailing = 0;
  for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
    const baseline = contextBaseline(entry);
    if (typeof baseline === "number") return baseline + trailing;
    if (baseline) return baseline.stats ? baseline.stats.tokensAfter + trailing : null;
    if (baseline === null) {
      if (entry.type === "compaction" || edited) return null;
      // A native edit invalidates earlier usage. Use the new projection when no reconstruction needs replay.
      const current = typeof messages === "function" ? messages() : messages;
      let tokens = 0;
      for (let i = 0; i < current.length; i++) {
        tokens += messageTokens(current[i]);
      }
      return tokens;
    }
    if (entry.type !== "message" && entry.type !== "custom_message" && entry.type !== "branch_summary") continue;
    const added = sessionEntryToContextMessages(entry);
    for (let i = 0; i < added.length; i++) {
      trailing += messageTokens(added[i]);
    }
  }
  return trailing;
}

function summaryMessage(summary: string, timestamp: number): AgentMessage {
  return {
    role: "custom", customType: RECORD_TYPE, content: summary, display: false, timestamp,
  };
}

function onlyThinkingIndex(content: readonly AssistantBlock[]): number {
  let index = -1;
  for (let i = 0; i < content.length; i++) {
    if (content[i].type !== "thinking") continue;
    if (index !== -1) return -1;
    index = i;
  }
  return index;
}

export type HistoryProjection = Pick<SessionProjection, "entries" | "messages">;

/** Position binds saved edits to entries, even when an earlier extension changes their contents. */
function matchesHistory(projection: HistoryProjection, request: readonly AgentMessage[]): boolean {
  const { messages } = projection;
  if (messages.length !== request.length) return false;
  for (let i = 0; i < messages.length; i++) {
    const saved = messages[i];
    const current = request[i];
    if (saved.role !== current.role) return false;
    if (saved.role === "assistant" && current.role === "assistant") {
      if (saved.content.length !== current.content.length) return false;
      for (let j = 0; j < saved.content.length; j++) {
        if (saved.content[j].type !== current.content[j].type) return false;
      }
    } else if (saved.role === "bashExecution" && current.role === "bashExecution") {
      if (!!saved.excludeFromContext !== !!current.excludeFromContext) return false;
    }
  }
  return true;
}

export function indexHistory(projection: HistoryProjection): Row[];
export function indexHistory(projection: HistoryProjection, request: readonly AgentMessage[]): Row[] | undefined;
export function indexHistory(projection: HistoryProjection, request?: readonly AgentMessage[]): Row[] | undefined {
  if (request && !matchesHistory(projection, request)) return undefined;

  const edits = new Map<string, Edit>();
  const detached = new Set<string>();
  const tails = new Map<string, string>();
  type IndexedSummary = [key: string, text: string];
  let ranges: Map<string, IndexedSummary[]> | undefined;
  for (const { sourceEntry } of projection.entries) {
    if (sourceEntry.type !== "custom" || sourceEntry.customType !== RECORD_TYPE) continue;
    const record = readRecord(sourceEntry.data);
    if (!record) continue;
    for (const [key, edit] of record.edits) edits.set(key, edit);
    if (record.detached) for (const key of record.detached) detached.add(key);
    if (record.summary) tails.set(sourceEntry.id, record.summary);
    if (record.rangeSummaries) {
      ranges ??= new Map();
      for (let i = 0; i < record.rangeSummaries.length; i++) {
        const [after, text] = record.rangeSummaries[i];
        const inserted: IndexedSummary = [`${sourceEntry.id}:range:${i}`, text];
        const siblings = ranges.get(after);
        if (siblings) siblings.push(inserted);
        else ranges.set(after, [inserted]);
      }
    }
  }

  const rows: Row[] = [];
  let messageIndex = 0;
  let pendingResults: Set<string> | undefined;
  let queuedTails: [key: string, message: AgentMessage][] | undefined;
  const addRow = (key: string, role: Role, message: AgentMessage, block?: AssistantBlock, reasoningTokens?: number) => {
    const protectedRow = role === "SYSTEM";
    const edit = protectedRow ? undefined : edits.get(key);
    if (edit === null) return;
    rows.push({
      key, role: edit?.summary ? "SUMMARY" : role, protected: protectedRow, message, block, edit,
      detached: detached.has(key), reasoningTokens,
    });
  };
  const add = (key: string, role: Role, message: AgentMessage, block?: AssistantBlock, reasoningTokens?: number) => {
    addRow(key, role, message, block, reasoningTokens);
    if (!ranges?.size) return;
    const pending = ranges.get(key);
    if (!pending) return;
    ranges.delete(key);
    // Reuse the anchor's list as a stack. Visit newer siblings first, even if an anchor now drops out.
    while (pending.length) {
      const [inserted, text] = pending.pop()!;
      addRow(inserted, "SUMMARY", summaryMessage(text, message.timestamp));
      const nested = ranges.get(inserted);
      if (nested) {
        ranges.delete(inserted);
        for (let i = 0; i < nested.length; i++) pending.push(nested[i]);
      }
    }
  };
  const flushTails = () => {
    if (!queuedTails) return;
    for (const [key, message] of queuedTails) add(key, "SUMMARY", message);
    queuedTails = undefined;
  };
  if (projection.messages[0]?.role !== "system") {
    // An empty or legacy branch may have no saved system entry yet.
    add("system", "SYSTEM", { role: "system", content: "", timestamp: 0 });
  }
  for (const { sourceEntry, messages } of projection.entries) {
    for (let i = 0; i < messages.length; i++) {
      const message = request?.[messageIndex] ?? messages[i];
      messageIndex++;
      if (message.role === "bashExecution" && message.excludeFromContext) continue;
      if (pendingResults?.size && message.role !== "toolResult" && message.role !== "system") {
        pendingResults.clear();
        flushTails();
      }
      const key = `${sourceEntry.id}:${i}`;
      if (message.role === "assistant" && message.content.length) {
        // Provider usage is per response. It belongs to a row only if it describes one THINK block.
        const reasoning = message.usage.reasoning;
        const thinkingIndex = reasoning === undefined ? -1 : onlyThinkingIndex(message.content);
        for (let j = 0; j < message.content.length; j++) {
          const block = message.content[j];
          const role = block.type === "thinking" ? "THINK" : block.type === "toolCall" ? "TOOLCALL" : "ASSISTANT";
          if (tails.size && block.type === "toolCall") (pendingResults ??= new Set()).add(block.id);
          add(`${key}:${j}`, role, message, block, j === thinkingIndex ? reasoning : undefined);
        }
      } else {
        add(key, ROLES[message.role], message);
        if (message.role === "toolResult" && pendingResults?.delete(message.toolCallId) && !pendingResults.size) {
          flushTails();
        }
      }
    }
    const summary = tails.get(sourceEntry.id);
    if (summary !== undefined) {
      const key = `${sourceEntry.id}:summary`;
      const message = summaryMessage(summary, Date.parse(sourceEntry.timestamp));
      // A summary is a user message; keep it outside a native tool exchange.
      if (pendingResults?.size) (queuedTails ??= []).push([key, message]);
      else add(key, "SUMMARY", message);
    }
  }
  flushTails();
  return rows;
}

export function protectHistory(rows: readonly Row[], selectors: ReadonlySet<string>): void {
  if (!selectors.size) return;
  const allTools = selectors.has("TOOL");
  for (const row of rows) {
    if (row.protected) continue;
    const { role, message, block } = row;
    if (selectors.has(role)) {
      row.protected = true;
    } else if (role === "ASSISTANT" && message.role === "assistant") {
      row.protected = selectors.has(message.stopReason === "stop" ? "ASSISTANT:end" : "ASSISTANT:mid");
    } else if (role === "TOOLCALL" && block?.type === "toolCall") {
      row.protected = allTools || selectors.has(`TOOL:${block.name}`);
    } else if (role === "TOOLRESULT" && message.role === "toolResult") {
      row.protected = allTools || selectors.has(`TOOL:${message.toolName}`);
    }
  }
}

function contentHead(content: string | readonly (TextContent | { type: "image" })[], limit: number): string {
  if (typeof content === "string") return content.slice(0, limit);
  let text = "";
  for (const value of content) {
    if (text.length >= limit) break;
    if (text) text += "\n";
    const part = value.type === "text" ? value.text : "[image]";
    text += part.slice(0, limit - text.length);
  }
  return text;
}

function thinkingText(block: ThinkingBlock): string {
  // Pi's Anthropic and Bedrock adapters use this marker for opaque payloads.
  // Bedrock can also supply text in the same block. Keep that text for the preview.
  return block.redacted ? block.thinking.replace(REDACTED_PLACEHOLDER, "").trim() : block.thinking;
}

export function rowHead(row: Row, limit: number): string {
  if (row.edit) return row.edit.text.slice(0, limit);
  const { block, message } = row;
  if (block?.type === "text") return block.text.slice(0, limit);
  if (block?.type === "thinking") return thinkingText(block).slice(0, limit);
  if (block?.type === "toolCall") return jsonPrefix(block.arguments, limit);
  switch (message.role) {
    case "assistant": return "";
    case "branchSummary":
    case "compactionSummary": return message.summary.slice(0, limit);
    case "bashExecution": {
      const head = `$ ${message.command}\n`.slice(0, limit);
      return head + message.output.slice(0, limit - head.length);
    }
    default: return contentHead(message.content, limit);
  }
}

export function rowPreviewHead(row: Row, limit: number): string {
  if (row.role === "TOOLCALL" && row.block?.type === "toolCall") {
    const prefix = `${row.block.name} `.slice(0, limit);
    return prefix + rowHead(row, limit - prefix.length);
  }
  return rowHead(row, limit);
}

export function rowImageCount({ edit, message }: Row): number {
  // Edits replace the original content with text, even when a preview includes "[image]".
  if (edit || (message.role !== "user" && message.role !== "toolResult" && message.role !== "custom")) return 0;
  const { content } = message;
  if (typeof content === "string") return 0;
  let count = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i].type === "image") count++;
  }
  return count;
}

export function rowTokens(row: Row, size = jsonLength): number {
  if (row.edit) return Math.ceil(row.edit.text.length / 4);
  const { block } = row;
  if (block?.type === "toolCall") return Math.ceil((block.name.length + size(block.arguments)) / 4);
  if (block?.type === "thinking") return row.reasoningTokens ?? Math.ceil(thinkingText(block).length / 4);
  if (block?.type === "text") return Math.ceil(block.text.length / 4);
  return messageTokens(row.message, size);
}

export interface RenderOptions {
  changes?: ReadonlyMap<string, Edit>;
  summary?: string;
  rangeSummaries?: ReadonlyMap<string, string>;
  detached?: ReadonlySet<string>;
}

export function renderHistory(
  rows: readonly Row[], { changes, summary, rangeSummaries, detached }: RenderOptions = {},
): AgentMessage[] {
  const messages: AgentMessage[] = [];
  const calls = new Set<string>();
  let assistant: AssistantMessage | undefined;
  let blocks: AssistantBlock[] = [];
  let unchanged = true;
  const flush = () => {
    if (!assistant) return;
    messages.push(unchanged && assistant.content.length === blocks.length ? assistant : { ...assistant, content: blocks });
    assistant = undefined;
    blocks = [];
    unchanged = true;
  };
  const addSummary = (body: string, timestamp: number) => {
    messages.push({
      role: "user",
      content: [{ type: "text", text: historyText("SUMMARY", body) }],
      timestamp,
    });
  };

  for (const row of rows) {
    if (row.key === "system") continue; // The synthetic index row was never sent by Pi.
    const change = changes?.get(row.key);
    const edit = change === undefined ? row.edit : change;
    const asHistory = row.detached || detached?.has(row.key);
    const { message, block } = row;
    if (edit !== null && message.role === "assistant" && block && row.role !== "SUMMARY" && !edit?.summary) {
      if (assistant !== message) {
        flush();
        assistant = message;
      }
      if (block.type === "toolCall" && (edit || asHistory)) {
        const body = edit?.text ?? JSON.stringify(block.arguments);
        blocks.push({ type: "text", text: historyText("TOOLCALL", body, block.name) });
        unchanged = false;
      } else if (edit) {
        const text = block.type === "thinking" ? historyText("THINK", edit.text) : edit.text;
        blocks.push({ type: "text", text });
        unchanged = false;
      } else {
        blocks.push(block);
        if (block.type === "toolCall") calls.add(block.id);
      }
    } else if (edit !== null) {
      flush();
      if (edit && (row.role === "SUMMARY" || edit.summary)) {
        addSummary(edit.text, message.timestamp);
      } else if (row.role === "SUMMARY" && message.role === "custom" && typeof message.content === "string") {
        addSummary(message.content, message.timestamp);
      } else if (message.role === "toolResult" && (asHistory || (edit && !calls.has(message.toolCallId)))) {
        messages.push({
          role: "custom", customType: RECORD_TYPE, display: false, timestamp: message.timestamp,
          content: toolResultHistory(message.toolName, edit?.text ?? message.content),
        });
      } else if (!edit) {
        messages.push(message);
      } else if (message.role === "user" || message.role === "custom") {
        messages.push({ ...message, content: edit.text });
      } else if (message.role === "assistant" || message.role === "toolResult") {
        messages.push({ ...message, content: [{ type: "text", text: edit.text }] });
      } else {
        messages.push({
          role: "custom", customType: RECORD_TYPE, content: historyText(row.role, edit.text), display: false, timestamp: message.timestamp,
        });
      }
    }
    const inserted = rangeSummaries?.get(row.key);
    if (inserted !== undefined) {
      flush();
      addSummary(inserted, row.message.timestamp);
    }
  }
  flush();
  if (summary !== undefined) addSummary(summary, messages.at(-1)?.timestamp ?? 0);
  return messages;
}
