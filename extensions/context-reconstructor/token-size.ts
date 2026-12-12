/** Use Pi's per-message size convention without serializing tool JSON into a string. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { Edit, Row } from "./history.ts";
import { jsonLength } from "./json-shape.ts";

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
