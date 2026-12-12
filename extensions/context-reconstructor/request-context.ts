/** Convert session messages and select provider options for both planning modes. */

import { isDeepStrictEqual } from "node:util";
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

export function providerMessages(messages: AgentMessage[], blockImages: boolean, prefix?: Message[]): Message[] {
  const converted = convertToLlm(messages);
  const result = prefix ? prefix.concat(converted) : converted;
  if (!blockImages) return result;
  // Planning does not go through Pi's SDK image filter.
  for (let i = 0; i < result.length; i++) {
    const message = result[i];
    if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string" ||
        !message.content.some((block) => block.type === "image")) continue;
    const content: TextContent[] = [];
    for (const block of message.content) {
      const text = block.type === "image" ? BLOCKED_IMAGE : block;
      if (text.text !== BLOCKED_IMAGE.text || content.at(-1)?.text !== text.text) content.push(text);
    }
    result[i] = { ...message, content };
  }
  return result;
}

function excluded(message: AgentMessage): boolean {
  return message.role === "bashExecution" && message.excludeFromContext === true;
}

/** Find where new provider-visible history starts, without converting the shared prefix. */
export function providerPrefixEnd(
  previous: readonly AgentMessage[], current: readonly AgentMessage[], blockImages: boolean, previousCount: number,
): number {
  if (previous.length < previousCount) return -1;
  let end = 0;
  for (let i = 0; i < previousCount; i++) {
    const prior = previous[i];
    if (excluded(prior)) continue;
    while (end < current.length && excluded(current[end])) end++;
    if (end === current.length) return -1;
    const next = current[end++];
    if (isDeepStrictEqual(prior, next)) continue;
    // A changed raw message may still produce the same provider message, e.g.
    // when only extension metadata or a blocked image has changed.
    if (!isDeepStrictEqual(providerMessages([prior], blockImages)[0], providerMessages([next], blockImages)[0])) {
      return -1;
    }
  }
  return end;
}

function defaultOptions(ctx: ExtensionContext, settings: SettingsManager, signal: AbortSignal): ModelsSimpleStreamOptions {
  const provider = settings.getProviderRetrySettings();
  const idleTimeout = settings.getHttpIdleTimeoutMs();
  const thinkingLevel = ctx.thinkingLevel;
  return {
    signal,
    reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
    thinkingBudgets: settings.getThinkingBudgets(),
    transport: settings.getTransport(),
    timeoutMs: provider.timeoutMs ?? (idleTimeout === 0 ? 2147483647 : idleTimeout),
    websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
    maxRetries: provider.maxRetries,
    maxRetryDelayMs: provider.maxRetryDelayMs,
  };
}

export function planningOptions(
  ctx: ExtensionContext, settings: SettingsManager, signal: AbortSignal, source: PlanningSource, input: string, maxTokens: number,
): ModelsSimpleStreamOptions {
  if (!source.prefixMode) {
    const options = defaultOptions(ctx, settings, signal);
    options.maxTokens = maxTokens;
    options.sessionId = uuidv7();
    options.cacheRetention = "none";
    return options;
  }

  // Keep the provider's cache key and settings, without feeding the Edit-Script
  // into the agent or updating continuation state on providers that support isolation.
  const native = source.options ?? defaultOptions(ctx, settings, signal);
  const { onResponse, onProviderStreamEvent, ...options } = native;
  options.signal = signal;
  options.sessionId = ctx.sessionManager.getSessionId();
  options.disableContinuation = true;
  options.onPayload = async (payload, model) => {
    const actual = await native.onPayload?.(payload, model) ?? payload;
    retainCacheBoundary(model.api, actual, input, source.cache);
    return actual;
  };
  return options;
}
