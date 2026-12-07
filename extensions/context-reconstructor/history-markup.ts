/** Wrap replayed history for the model without flattening tool result images. */

import type { ToolResultMessage } from "@earendil-works/pi-ai";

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
