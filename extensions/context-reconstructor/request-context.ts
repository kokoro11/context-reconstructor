/** Apply Pi's provider settings to independent planning requests. */

import { uuidv7, type Message, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { convertToLlm, type SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { renderHistory, type Row } from "./history.ts";

export function planningHistory(rows: readonly Row[], blockImages: boolean): Message[] {
  const messages = convertToLlm(renderHistory(rows));
  if (!blockImages) return messages;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if ((message.role !== "user" && message.role !== "toolResult") ||
        !Array.isArray(message.content) || !message.content.some((block) => block.type === "image")) continue;
    const content = message.content
      .map((block) => block.type === "image" ? { type: "text" as const, text: "Image reading is disabled." } : block)
      .filter((block, j, all) => block.text !== "Image reading is disabled." || all[j - 1]?.text !== block.text);
    messages[i] = { ...message, content };
  }
  return messages;
}

export function planningOptions(ctx: ExtensionContext, settings: SettingsManager, signal: AbortSignal): SimpleStreamOptions {
  const provider = settings.getProviderRetrySettings();
  const idleTimeout = settings.getHttpIdleTimeoutMs();
  const thinkingLevel = ctx.thinkingLevel;
  return {
    signal,
    // Keep planning requests away from the active conversation's provider state.
    sessionId: uuidv7(),
    cacheRetention: "none",
    reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
    thinkingBudgets: settings.getThinkingBudgets(),
    transport: settings.getTransport(),
    timeoutMs: provider.timeoutMs ?? (idleTimeout === 0 ? 2147483647 : idleTimeout),
    websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
    maxRetries: provider.maxRetries,
    maxRetryDelayMs: provider.maxRetryDelayMs,
  };
}
