/** Format replayed history and preserve its indexed roles without adding metadata to provider messages. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";

export type HistoryLabel =
  | { role: "THINK" | "SUMMARY" | "BASH" }
  | { role: "TOOLCALL" | "TOOLRESULT"; tool: string };
export type SavedLabel = [message: number, block: number, label: HistoryLabel];

const labels = new WeakMap<object, HistoryLabel>();
export const historyLabel = (value: object): HistoryLabel | undefined => labels.get(value);

export function labelHistory<T extends object>(value: T, label: HistoryLabel): T {
  labels.set(value, label);
  return value;
}

export function saveLabels(messages: AgentMessage[]): SavedLabel[] | undefined {
  let saved: SavedLabel[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const label = historyLabel(message);
    if (label) {
      (saved ??= []).push([i, -1, label]);
    } else if (message.role === "assistant") {
      for (let j = 0; j < message.content.length; j++) {
        const label = historyLabel(message.content[j]);
        if (label) {
          (saved ??= []).push([i, j, label]);
        }
      }
    }
  }
  return saved;
}

export function restoreLabels(messages: AgentMessage[], saved: unknown): void {
  if (!Array.isArray(saved)) {
    return;
  }
  for (const item of saved) {
    if (!Array.isArray(item)) {
      continue;
    }
    const [i, j, label] = item;
    if (!Number.isSafeInteger(i) || !Number.isSafeInteger(j) || !label || typeof label !== "object") {
      continue;
    }
    const message = messages[i];
    const target = j === -1 ? message : message?.role === "assistant" && message.content[j];
    if (target && (label.role === "THINK" || label.role === "SUMMARY" || label.role === "BASH" ||
        ((label.role === "TOOLCALL" || label.role === "TOOLRESULT") && typeof label.tool === "string"))) {
      labels.set(target, label);
    }
  }
}

const CLOSING_TAG = "</context_message>";
const END = `\n${CLOSING_TAG}`;
const ATTRIBUTE_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

function escapeAttributeCharacter(character: string): string {
  return ATTRIBUTE_ESCAPES[character];
}

function escapeBody(body: string): string {
  return body.replaceAll(CLOSING_TAG, "&lt;/context_message&gt;");
}

function opening(role: string, tool?: string): string {
  const attribute = tool === undefined ? "" : ` tool="${tool.replace(/[&<>"]/g, escapeAttributeCharacter)}"`;
  return `<context_message role="${role.toLowerCase()}"${attribute}>\n`;
}

export function historyText(role: string, body: string, tool?: string): string {
  return opening(role, tool) + escapeBody(body) + END;
}

export function toolResultHistory(tool: string, content: string | ToolResultMessage["content"]): ToolResultMessage["content"] {
  if (typeof content === "string") return [{ type: "text", text: historyText("TOOLRESULT", content, tool) }];
  const start = opening("TOOLRESULT", tool);
  const last = content.length - 1;
  if (last < 0) return [{ type: "text", text: start + END }];

  const wrapped: ToolResultMessage["content"] = [];
  if (content[0].type === "image") wrapped.push({ type: "text", text: start });
  for (let i = 0; i <= last; i++) {
    const block = content[i];
    if (block.type === "image") {
      wrapped.push(block);
    } else {
      const text = escapeBody(block.text);
      wrapped.push({ type: "text", text: (i === 0 ? start : "") + text + (i === last ? END : "") });
    }
  }
  if (content[last].type === "image") wrapped.push({ type: "text", text: END });
  return wrapped;
}

function unwrap(text: string, limit: number): string {
  const start = text.indexOf("\n") + 1;
  const end = text.lastIndexOf(END);
  return text.slice(start, Math.min(end < start ? text.length : end, start + limit));
}

export function historyHead(content: UserMessage["content"], limit: number, wrapped: boolean): string {
  if (typeof content !== "string" && content.length === 1 && content[0].type === "text") {
    content = content[0].text;
  }
  if (typeof content === "string") {
    return wrapped ? unwrap(content, limit) : content.slice(0, limit);
  }
  // For replayed tool results, allow room for the tags around text and images.
  const first = content[0];
  const start = wrapped && first?.type === "text" ? first.text.indexOf("\n") + 1 : 0;
  const budget = wrapped ? start + limit + END.length : limit;
  let text = "";
  for (let i = 0; i < content.length && text.length < budget; i++) {
    if (text) {
      text += "\n";
    }
    const block = content[i];
    const part = block.type === "text" ? block.text : "[image]";
    text += part.slice(0, budget - text.length);
  }
  return wrapped ? unwrap(text, limit) : text;
}
