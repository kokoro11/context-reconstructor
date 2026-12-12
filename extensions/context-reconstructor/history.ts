/** Index Pi messages and render the edits for one reconstruction. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  calculateContextTokens, sessionEntryToContextMessages, type ExtensionContext, type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { readCheckpoint, RECORD_TYPE } from "./checkpoint.ts";
import { historyLabel, labelHistory, type HistoryLabel } from "./history-labels.ts";
import { historyText, toolResultHistory } from "./history-markup.ts";
import { jsonLength, jsonPrefix } from "./json-shape.ts";
import { estimateHistoryTokens, messageTokens } from "./token-size.ts";

type AssistantBlock = AssistantMessage["content"][number];
type ThinkingBlock = Extract<AssistantBlock, { type: "thinking" }>;
type Role = "SYSTEM" | "USER" | "ASSISTANT" | "THINK" | "TOOLCALL" | "TOOLRESULT" | "SUMMARY" | "BASH" | "CUSTOM";

export interface Row {
  role: Role;
  protected: boolean;
  message: AgentMessage;
  block?: AssistantBlock;
  label?: HistoryLabel;
  reasoningTokens?: number;
}

const REDACTED_PLACEHOLDER = "[Reasoning redacted]";
const SYSTEM_PLACEHOLDER = { role: "system", content: "", timestamp: 0 } as const;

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

type SessionTail = Pick<ExtensionContext["sessionManager"], "getLeafEntry" | "getEntry">;

/** Count backwards to the latest usable model or checkpoint estimate. */
export function sessionTokens(
  manager: SessionTail, messages: readonly AgentMessage[] | (() => readonly AgentMessage[]),
): number {
  let trailing = 0;
  for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
    if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "assistant" && message.usage && message.stopReason !== "error" && message.stopReason !== "aborted") {
        const tokens = calculateContextTokens(message.usage);
        if (tokens > 0) {
          return tokens + trailing;
        }
      }
    } else if (entry.type === "compaction" || entry.type === "context_edit") {
      const saved = readCheckpoint(entry);
      if (saved) {
        return saved.result.tokensAfter + trailing;
      }
      // A native edit invalidates all earlier counts.
      return estimateHistoryTokens(typeof messages === "function" ? messages() : messages);
    } else if (entry.type !== "custom_message" && entry.type !== "branch_summary") {
      continue;
    }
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

export function indexHistory({ messages }: Pick<HistoryProjection, "messages">, selectors?: ReadonlySet<string>): Row[] {
  const rows: Row[] = [];
  const add = (role: Role, message: AgentMessage, block?: AssistantBlock, reasoningTokens?: number) => {
    const label = historyLabel(block ?? message);
    const row: Row = { role: label?.role ?? role, protected: role === "SYSTEM", message, block, label, reasoningTokens };
    if (!row.protected && selectors?.size) {
      row.protected = matchesSelector(row, selectors);
    }
    rows.push(row);
  };
  if (messages[0]?.role !== "system") {
    add("SYSTEM", SYSTEM_PLACEHOLDER);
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

function matchesSelector(row: Row, selectors: ReadonlySet<string>): boolean {
  const { role, message } = row;
  if (selectors.has(role)) {
    return true;
  }
  if (role === "ASSISTANT" && message.role === "assistant") {
    return selectors.has(message.stopReason === "stop" ? "ASSISTANT:end" : "ASSISTANT:mid");
  }
  return (role === "TOOLCALL" || role === "TOOLRESULT") &&
    (selectors.has("TOOL") || selectors.has(`TOOL:${toolName(row)}`));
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

/** Missing rows stay intact, null drops a row, and any string (even "") replaces its text. */
export type Edit = string | null;
export interface HistoryEdits {
  changes: ReadonlyMap<number, Edit>;
  summary?: string;
  rangeSummaries?: ReadonlyMap<number, string>;
  detached?: ReadonlySet<number>;
}

function summaryMessage(body: string, timestamp: number): AgentMessage {
  return labelHistory({
    role: "user", content: [{ type: "text", text: historyText("SUMMARY", body) }], timestamp,
  }, { role: "SUMMARY" });
}

function renderBlock(row: Row, text: string): AssistantBlock {
  if (row.role === "TOOLCALL") {
    const tool = toolName(row)!;
    return labelHistory({ type: "text", text: historyText("TOOLCALL", text, tool) }, { role: "TOOLCALL", tool });
  }
  if (row.role === "THINK") {
    return labelHistory({ type: "text", text: historyText("THINK", text) }, { role: "THINK" });
  }
  return { type: "text", text };
}

function replayResult(tool: string, content: string | ToolResultMessage["content"], timestamp: number): AgentMessage {
  return labelHistory({
    role: "custom", customType: RECORD_TYPE, display: false, timestamp, content: toolResultHistory(tool, content),
  }, { role: "TOOLRESULT", tool });
}

function renderMessage(row: Row, text: string | undefined, detached: boolean, calls: ReadonlySet<string>): AgentMessage {
  const { message, role } = row;
  const { timestamp } = message;
  if (message.role === "toolResult" && (detached || (text !== undefined && !calls.has(message.toolCallId)))) {
    return replayResult(message.toolName, text ?? message.content, timestamp);
  }
  if (text === undefined) {
    return message;
  }
  if (row.label?.role === "TOOLRESULT") {
    return replayResult(row.label.tool, text, timestamp);
  }
  if (role === "SUMMARY") {
    return summaryMessage(text, timestamp);
  }
  if (message.role === "user" || message.role === "custom") {
    return { ...message, content: text };
  }
  if (message.role === "assistant" || message.role === "toolResult") {
    return { ...message, content: [{ type: "text", text }] };
  }
  return labelHistory({
    role: "custom", customType: RECORD_TYPE, content: historyText("BASH", text), display: false, timestamp,
  }, { role: "BASH" });
}

export function renderHistory(rows: readonly Row[], { changes, summary, rangeSummaries, detached }: HistoryEdits): AgentMessage[] {
  const messages: AgentMessage[] = [];
  const calls = new Set<string>();
  let assistant: AssistantMessage | undefined;
  let kept = 0;
  let blocks: AssistantBlock[] | undefined;
  const flush = () => {
    if (!assistant) {
      return;
    }
    const content = blocks ?? (kept === assistant.content.length ? assistant.content : assistant.content.slice(0, kept));
    messages.push(content === assistant.content ? assistant : { ...assistant, content });
    assistant = undefined;
    blocks = undefined;
    kept = 0;
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const { message, block } = row;
    if (message === SYSTEM_PLACEHOLDER) {
      continue;
    }
    const edit = changes.get(i);
    const asHistory = detached?.has(i) === true;
    if (edit !== null && message.role === "assistant" && block && row.role !== "SUMMARY") {
      if (assistant !== message) {
        flush();
        assistant = message;
      }
      const text = asHistory && block.type === "toolCall" ? JSON.stringify(block.arguments) : edit;
      const rendered = text === undefined ? block : renderBlock(row, text);
      if (rendered.type === "toolCall") {
        calls.add(rendered.id);
      }
      // Reuse the original content until a block changes or shifts position.
      if (!blocks && rendered !== message.content[kept]) {
        blocks = message.content.slice(0, kept);
      }
      blocks?.push(rendered);
      kept++;
    } else if (edit !== null) {
      flush();
      messages.push(renderMessage(row, edit, asHistory, calls));
    }
    const inserted = rangeSummaries?.get(i);
    if (inserted !== undefined) {
      flush();
      messages.push(summaryMessage(inserted, message.timestamp));
    }
  }
  flush();
  if (summary !== undefined) {
    messages.push(summaryMessage(summary, messages.at(-1)?.timestamp ?? 0));
  }
  return messages;
}
