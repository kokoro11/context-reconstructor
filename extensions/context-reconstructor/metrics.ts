/** Estimate context size and measure the effect of edits on the indexed history. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { isToolReminder, renderHistory, type Edit, type ReconstructionStats, type RenderOptions, type Row } from "./history.ts";

export function contextTokens(messages: readonly AgentMessage[]): number {
  const system = getCurrentSystemMessage(messages);
  let tokens = system ? estimateTokens(system) : 0;
  for (const message of messages) {
    if (message.role !== "system" && !isToolReminder(message)) tokens += estimateTokens(message);
  }
  return tokens;
}

export function measureReconstruction(
  rows: readonly Row[],
  options: RenderOptions & { changes: ReadonlyMap<string, Edit> },
  tokensBefore = contextTokens(renderHistory(rows)),
): ReconstructionStats {
  let tokensAfter = contextTokens(renderHistory(rows, options));
  for (const { key, role, block, reasoningTokens, edit } of rows) {
    if (role !== "THINK" || block?.type !== "thinking" || reasoningTokens === undefined || edit) continue;
    // Pi's character-based estimate already counts the readable part.
    const hidden = Math.max(0, reasoningTokens - Math.ceil(block.thinking.length / 4));
    tokensBefore += hidden;
    if (!options.changes.has(key)) tokensAfter += hidden;
  }
  return { kept: rows.length - options.changes.size, tokensBefore, tokensAfter };
}
