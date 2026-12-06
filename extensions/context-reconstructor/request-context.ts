/** Convert session messages and select provider options for both planning modes. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { uuidv7, type Message, type ModelsSimpleStreamOptions, type TextContent } from "@earendil-works/pi-ai";
import { convertToLlm, type SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { retainCacheBoundary, type CacheMessages } from "./cache-boundary.ts";

export type PlannerModel = NonNullable<ExtensionContext["model"]>;
export type PlanningSource = {
  model: PlannerModel;
  messages: Message[];
  prefixMode: boolean;
  options?: ModelsSimpleStreamOptions;
  cache?: CacheMessages;
};

const BLOCKED_IMAGE: TextContent = { type: "text", text: "Image reading is disabled." };

export function providerMessages(messages: AgentMessage[], blockImages: boolean): Message[] {
  const converted = convertToLlm(messages);
  if (!blockImages) return converted;
  // Planning does not go through Pi's SDK image filter.
  for (let i = 0; i < converted.length; i++) {
    const message = converted[i];
    if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string" ||
        !message.content.some((block) => block.type === "image")) continue;
    const content: TextContent[] = [];
    for (const block of message.content) {
      const text = block.type === "image" ? BLOCKED_IMAGE : block;
      if (text.text !== BLOCKED_IMAGE.text || content.at(-1)?.text !== text.text) content.push(text);
    }
    converted[i] = { ...message, content };
  }
  return converted;
}

export function planningOptions(
  ctx: ExtensionContext, settings: SettingsManager, signal: AbortSignal, source: PlanningSource, input: string, maxTokens: number,
): ModelsSimpleStreamOptions {
  const provider = settings.getProviderRetrySettings();
  const idleTimeout = settings.getHttpIdleTimeoutMs();
  const thinkingLevel = ctx.thinkingLevel;
  const defaults: ModelsSimpleStreamOptions = {
    signal,
    reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
    thinkingBudgets: settings.getThinkingBudgets(),
    transport: settings.getTransport(),
    timeoutMs: provider.timeoutMs ?? (idleTimeout === 0 ? 2147483647 : idleTimeout),
    websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
    maxRetries: provider.maxRetries,
    maxRetryDelayMs: provider.maxRetryDelayMs,
  };
  if (!source.prefixMode) return { ...defaults, maxTokens, sessionId: uuidv7(), cacheRetention: "none" };

  // Keep the provider's cache key and settings, without feeding the Edit-Script
  // into the agent or updating continuation state on providers that support isolation.
  const { onResponse: _response, onProviderStreamEvent: _events, ...native } = source.options ?? defaults;
  return {
    ...native,
    signal,
    sessionId: ctx.sessionManager.getSessionId(),
    disableContinuation: true,
    async onPayload(payload, model) {
      const actual = await native.onPayload?.(payload, model) ?? payload;
      retainCacheBoundary(model.api, actual, input, source.cache);
      return actual;
    },
  };
}
