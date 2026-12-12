/** Index Pi messages and render the edits for one reconstruction. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import {
  calculateContextTokens, sessionEntryToContextMessages, type ExtensionContext, type SessionEntry, type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { readCheckpoint, RECORD_TYPE } from "./checkpoint.ts";
import { historyLabel, labelHistory, type HistoryLabel } from "./history-labels.ts";
import { historyText, toolResultHistory } from "./history-markup.ts";
import { jsonLength, jsonPrefix } from "./json-shape.ts";
import { messageTokens } from "./token-size.ts";

type AssistantBlock = AssistantMessage["content"][number];
type ThinkingBlock = Extract<AssistantBlock, { type: "thinking" }>;
type Role = "SYSTEM" | "USER" | "ASSISTANT" | "THINK" | "TOOLCALL" | "TOOLRESULT" | "SUMMARY" | "BASH" | "CUSTOM";
export type Edit = { text: string; summary?: true } | null;

export interface Row {
  key: string;
  role: Role;
  protected: boolean;
  message: AgentMessage;
  block?: AssistantBlock;
  label?: HistoryLabel;
  reasoningTokens?: number;
}

const REDACTED_PLACEHOLDER = "[Reasoning redacted]";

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

export type SessionTail = Pick<ExtensionContext["sessionManager"], "getLeafEntry" | "getEntry">;

/** Find a model count or a saved estimate without rebuilding the branch. */
function contextBaseline(entry: SessionEntry): number | null | undefined {
  if (entry.type === "message") {
    const message = entry.message;
    if (message.role === "assistant" && message.usage && message.stopReason !== "error" && message.stopReason !== "aborted") {
      const tokens = calculateContextTokens(message.usage);
      if (tokens > 0) return tokens;
    }
  } else if (entry.type === "compaction") {
    return readCheckpoint(entry)?.result.tokensAfter ?? null;
  } else if (entry.type === "context_edit") {
    return null;
  }
}

export function sessionTokens(
  manager: SessionTail, messages: readonly AgentMessage[] | (() => readonly AgentMessage[]),
): number {
  let trailing = 0;
  for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
    const baseline = contextBaseline(entry);
    if (typeof baseline === "number") return baseline + trailing;
    if (baseline === null) {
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

export function indexHistory({ messages }: Pick<HistoryProjection, "messages">): Row[] {
  const rows: Row[] = [];
  const add = (role: Role, message: AgentMessage, block?: AssistantBlock, reasoningTokens?: number) => {
    const label = historyLabel(block ?? message);
    rows.push({
      key: String(rows.length), role: label?.role ?? role, protected: role === "SYSTEM", message, block, label, reasoningTokens,
    });
  };
  if (messages[0]?.role !== "system") {
    rows.push({ key: "system", role: "SYSTEM", message: { role: "system", content: "", timestamp: 0 }, protected: true });
  }
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "bashExecution" && message.excludeFromContext) continue;
    if (message.role === "assistant" && message.content.length) {
      const reasoning = message.usage.reasoning;
      const thinkingIndex = reasoning === undefined ? -1 : onlyThinkingIndex(message.content);
      for (let j = 0; j < message.content.length; j++) {
        const block = message.content[j];
        const role = block.type === "thinking" ? "THINK" : block.type === "toolCall" ? "TOOLCALL" : "ASSISTANT";
        add(role, message, block, j === thinkingIndex ? reasoning : undefined);
      }
    } else {
      add(ROLES[message.role], message);
    }
  }
  return rows;
}

function toolName(row: Row): string | undefined {
  const { label, block, message } = row;
  if (label && "tool" in label) return label.tool;
  if (block?.type === "toolCall") return block.name;
  if (message.role === "toolResult") return message.toolName;
}

export function protectHistory(rows: readonly Row[], selectors: ReadonlySet<string>): void {
  if (!selectors.size) return;
  const allTools = selectors.has("TOOL");
  for (const row of rows) {
    if (row.protected) continue;
    const { role, message } = row;
    if (selectors.has(role)) {
      row.protected = true;
    } else if (role === "ASSISTANT" && message.role === "assistant") {
      row.protected = selectors.has(message.stopReason === "stop" ? "ASSISTANT:end" : "ASSISTANT:mid");
    } else if (role === "TOOLCALL" || role === "TOOLRESULT") {
      row.protected = allTools || selectors.has(`TOOL:${toolName(row)}`);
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

function unwrap(text: string, limit: number): string {
  const start = text.indexOf("\n") + 1;
  const end = text.lastIndexOf("\n</context_message>");
  return text.slice(start, Math.min(end < start ? text.length : end, start + limit));
}

export function rowHead(row: Row, limit: number): string {
  const { block, message } = row;
  if (block?.type === "text") return row.label ? unwrap(block.text, limit) : block.text.slice(0, limit);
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
    default: {
      if (!row.label) return contentHead(message.content, limit);
      // Generated user history has one text block, except for tool results that retain images.
      if (typeof message.content === "string") return unwrap(message.content, limit);
      if (message.content.length === 1 && message.content[0].type === "text") return unwrap(message.content[0].text, limit);
      const first = message.content[0];
      const start = first?.type === "text" ? first.text.indexOf("\n") + 1 : 0;
      return unwrap(contentHead(message.content, start + limit + "</context_message>".length + 1), limit);
    }
  }
}

export function rowPreviewHead(row: Row, limit: number): string {
  if (row.role === "TOOLCALL") {
    const prefix = `${toolName(row)} `.slice(0, limit);
    return prefix + rowHead(row, limit - prefix.length);
  }
  return rowHead(row, limit);
}

export function rowImageCount({ message }: Row): number {
  if (message.role !== "user" && message.role !== "toolResult" && message.role !== "custom") return 0;
  const { content } = message;
  if (typeof content === "string") return 0;
  let count = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i].type === "image") count++;
  }
  return count;
}

export function rowTokens(row: Row, size = jsonLength): number {
  if (row.label && (row.role === "THINK" || row.role === "TOOLCALL" || row.role === "SUMMARY")) {
    return Math.ceil(rowHead(row, Infinity).length / 4);
  }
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
    messages.push(labelHistory({
      role: "user",
      content: [{ type: "text", text: historyText("SUMMARY", body) }],
      timestamp,
    }, { role: "SUMMARY" }));
  };

  for (const row of rows) {
    if (row.key === "system") continue; // The synthetic index row was never sent by Pi.
    const edit = changes?.get(row.key);
    const asHistory = detached?.has(row.key);
    const { message, block } = row;
    if (edit !== null && message.role === "assistant" && block && row.role !== "SUMMARY" && !edit?.summary) {
      if (assistant !== message) {
        flush();
        assistant = message;
      }
      if (row.role === "TOOLCALL" && (edit || asHistory)) {
        const tool = toolName(row)!;
        const body = edit?.text ?? JSON.stringify((block as Extract<AssistantBlock, { type: "toolCall" }>).arguments);
        blocks.push(labelHistory({ type: "text", text: historyText("TOOLCALL", body, tool) }, { role: "TOOLCALL", tool }));
        unchanged = false;
      } else if (edit) {
        blocks.push(row.role === "THINK"
          ? labelHistory({ type: "text", text: historyText("THINK", edit.text) }, { role: "THINK" })
          : { type: "text", text: edit.text });
        unchanged = false;
      } else {
        blocks.push(block);
        if (block.type === "toolCall") calls.add(block.id);
      }
    } else if (edit !== null) {
      flush();
      if (edit && (row.role === "SUMMARY" || edit.summary)) {
        addSummary(edit.text, message.timestamp);
      } else if ((message.role === "toolResult" && (asHistory || (edit && !calls.has(message.toolCallId)))) ||
          (row.label?.role === "TOOLRESULT" && edit)) {
        const tool = toolName(row)!;
        messages.push(labelHistory({
          role: "custom", customType: RECORD_TYPE, display: false, timestamp: message.timestamp,
          content: toolResultHistory(tool, edit ? edit.text : (message as Extract<AgentMessage, { role: "toolResult" }>).content),
        }, { role: "TOOLRESULT", tool }));
      } else if (!edit) {
        messages.push(message);
      } else if (message.role === "user" || message.role === "custom") {
        messages.push({ ...message, content: edit.text });
      } else if (message.role === "assistant" || message.role === "toolResult") {
        messages.push({ ...message, content: [{ type: "text", text: edit.text }] });
      } else if (row.role === "BASH") {
        messages.push(labelHistory({
          role: "custom", customType: RECORD_TYPE, content: historyText("BASH", edit.text), display: false, timestamp: message.timestamp,
        }, { role: "BASH" }));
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
