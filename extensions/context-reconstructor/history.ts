/** Index, measure and render the active conversation for reconstruction. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  calculateContextTokens, estimateTokens, sessionEntryToContextMessages, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readCheckpoint, RECORD_TYPE } from "./checkpoint.ts";
import { historyHead, historyLabel, historyText, labelHistory, toolResultHistory, type HistoryLabel } from "./history-markup.ts";
import { jsonLength, jsonPrefix } from "./json-shape.ts";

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

/** Follow Pi's size convention without serializing full tool arguments. */
export function messageTokens(message: AgentMessage, size = jsonLength): number {
  if (message.role === "assistant") {
    let chars = 0;
    for (let i = 0; i < message.content.length; i++) {
      const block = message.content[i];
      if (block.type === "text") chars += block.text.length;
      else if (block.type === "thinking") chars += block.thinking.length;
      else chars += block.name.length + size(block.arguments);
    }
    return Math.ceil(chars / 4);
  }
  if (message.role === "system" && message.toolsAdded) {
    const { content, sections, toolsAdded } = message;
    let chars = 0;
    if (typeof content === "string") {
      chars = content.length;
    } else {
      for (let i = 0; i < content.length; i++) {
        chars += content[i].text.length;
      }
    }
    if (sections) {
      const values = Object.values(sections);
      for (let i = 0; i < values.length; i++) {
        chars += values[i]?.length ?? 0;
      }
    }
    return Math.ceil((chars + size(toolsAdded)) / 4);
  }
  return estimateTokens(message);
}

export function estimateHistoryTokens(
  messages: readonly AgentMessage[], rows?: readonly Row[], changes?: ReadonlyMap<number, Edit>,
): number {
  let tokens = 0;
  for (let i = 0; i < messages.length; i++) {
    tokens += messageTokens(messages[i]);
  }
  if (!rows) {
    return tokens;
  }
  for (let i = 0; i < rows.length; i++) {
    const { block, reasoningTokens } = rows[i];
    if (reasoningTokens !== undefined && block?.type === "thinking" && !changes?.has(i)) {
      // Pi's estimate already includes the visible thinking text.
      tokens += Math.max(0, reasoningTokens - Math.ceil(block.thinking.length / 4));
    }
  }
  return tokens;
}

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
    trailing += estimateHistoryTokens(sessionEntryToContextMessages(entry));
  }
  return trailing;
}

const isThinking = (block: AssistantBlock) => block.type === "thinking";

export function indexHistory(messages: readonly AgentMessage[], selectors?: ReadonlySet<string>): Row[] {
  const rows: Row[] = [];
  const add = (role: Role, message: AgentMessage, block?: AssistantBlock, reasoningTokens?: number) => {
    const label = historyLabel(block ?? message);
    const row: Row = { role: label?.role ?? role, protected: false, message, block, label, reasoningTokens };
    row.protected = role === "SYSTEM" || (!!selectors?.size && matchesSelector(row, selectors));
    rows.push(row);
  };
  if (messages[0]?.role !== "system") {
    add("SYSTEM", SYSTEM_PLACEHOLDER);
  }
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "bashExecution" && message.excludeFromContext) continue;
    if (message.role === "assistant" && message.content.length) {
      const { content, usage } = message;
      const first = usage.reasoning === undefined ? -1 : content.findIndex(isThinking);
      const reasoning = first >= 0 && first === content.findLastIndex(isThinking) ? usage.reasoning : undefined;
      for (let j = 0; j < content.length; j++) {
        const block = content[j];
        const role = block.type === "thinking" ? "THINK" : block.type === "toolCall" ? "TOOLCALL" : "ASSISTANT";
        add(role, message, block, j === first ? reasoning : undefined);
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
  if (role === "ASSISTANT" && message.role === "assistant") {
    return selectors.has(role) || selectors.has(message.stopReason === "stop" ? "ASSISTANT:end" : "ASSISTANT:mid");
  }
  return selectors.has(role) || ((role === "TOOLCALL" || role === "TOOLRESULT") &&
    (selectors.has("TOOL") || selectors.has(`TOOL:${toolName(row)}`)));
}

function thinkingText(block: ThinkingBlock): string {
  // Bedrock may include readable text alongside the opaque reasoning marker.
  return block.redacted ? block.thinking.replace("[Reasoning redacted]", "").trim() : block.thinking;
}

export function rowHead(row: Row, limit: number, preview = false): string {
  if (preview && row.role === "TOOLCALL") {
    const prefix = `${toolName(row)} `.slice(0, limit);
    return prefix + rowHead(row, limit - prefix.length);
  }
  const { block, message } = row;
  if (block?.type === "text") return historyHead(block.text, limit, !!row.label);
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
    default: return historyHead(message.content, limit, !!row.label);
  }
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

function renderMessage(row: Row, text: string | undefined, detached: boolean, calls: ReadonlySet<string>): AgentMessage {
  const { message, role } = row;
  const { timestamp } = message;
  if (role === "TOOLRESULT" && (detached || text !== undefined)) {
    if (text !== undefined && message.role === "toolResult" && !detached && calls.has(message.toolCallId)) {
      return { ...message, content: [{ type: "text", text }] };
    }
    const tool = toolName(row)!;
    const body = message.role === "toolResult" ? text ?? message.content : text!;
    return labelHistory({
      role: "custom", customType: RECORD_TYPE, display: false, timestamp, content: toolResultHistory(tool, body),
    }, { role: "TOOLRESULT", tool });
  }
  if (text === undefined) {
    return message;
  }
  if (role === "SUMMARY") {
    return summaryMessage(text, timestamp);
  }
  if (message.role === "user" || message.role === "custom") {
    return { ...message, content: text };
  }
  if (message.role === "assistant") {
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
