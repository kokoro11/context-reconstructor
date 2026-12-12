/** Prepare provider requests and reuse Pi's sent conversation prefix and cache markers when possible. */

import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  getInitialSystemMessage, normalizeContext, toToolDeclaration, uuidv7,
  type Api, type Context, type Message, type ModelsSimpleStreamOptions, type TextContent,
} from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionAPI, type ExtensionContext, type ModelRuntime, type SettingsManager } from "@earendil-works/pi-coding-agent";

export type PlannerModel = NonNullable<ExtensionContext["model"]>;
export type PlanningSource = {
  model: PlannerModel;
  messages: Message[];
  prefixMode: boolean;
  options?: ModelsSimpleStreamOptions;
  cache?: CacheMessages;
};

const BLOCKED_IMAGE: TextContent = { type: "text", text: "Image reading is disabled." };

function providerMessages(messages: AgentMessage[], blockImages: boolean, prefix?: Message[]): Message[] {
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
function providerPrefixEnd(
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

type Observe = (model: PlannerModel, context: Context, options: ModelsSimpleStreamOptions) => ModelsSimpleStreamOptions;
type Watch = { stop(): void; sessions: Map<string, Observe> };
const watchers = new WeakMap<ModelRuntime, Watch>();

function watchRuntime(ctx: ExtensionContext, observe: Observe): () => void {
  // Pi routes agent requests through the runtime behind the registry.
  const { runtime } = ctx.modelRegistry as unknown as { runtime?: ModelRuntime };
  if (!runtime) return () => {};
  let watch = watchers.get(runtime);
  if (!watch) {
    const sessions = new Map<string, Observe>();
    const original = runtime.streamSimple;
    const hadOwnStream = Object.hasOwn(runtime, "streamSimple");
    const stream: ModelRuntime["streamSimple"] = function (this: ModelRuntime, model, context, options) {
      const observe = options?.sessionId && !options.disableContinuation && sessions.get(options.sessionId);
      return original.call(this, model, context, observe ? observe(model, context, options) : options);
    };
    runtime.streamSimple = stream;
    watch = { sessions, stop() {
      if (runtime.streamSimple === stream) {
        if (hadOwnStream) runtime.streamSimple = original;
        else Reflect.deleteProperty(runtime, "streamSimple");
      }
      watchers.delete(runtime);
    } };
    watchers.set(runtime, watch);
  }
  const id = ctx.sessionManager.getSessionId();
  const { sessions, stop } = watch;
  sessions.set(id, observe);
  return () => {
    sessions.delete(id);
    if (!sessions.size) stop();
  };
}

type Expected = {
  selected: ExtensionContext["model"];
  thinkingLevel: ExtensionContext["thinkingLevel"];
  messages: AgentMessage[];
};
type Snapshot = Expected & {
  model: PlannerModel;
  actual: Message[];
  messageCount: number;
  options: ModelsSimpleStreamOptions;
  cache?: CacheMessages;
};

export function createRequestContext(pi: ExtensionAPI) {
  let expected: Expected | undefined;
  let last: Snapshot | undefined;
  let stop: (() => void) | undefined;

  return {
    start(ctx: ExtensionContext) {
      stop = watchRuntime(ctx, (model, context, options) => {
        if (!expected) return options;
        // Pi can append the assistant reply to its request list while streaming it.
        const snapshot: Snapshot = {
          ...expected, model, actual: normalizeContext(context).messages, messageCount: expected.messages.length, options, cache: undefined,
        };
        expected = undefined;
        last = snapshot;
        if (!supportsExplicitBoundary(model.api)) return options;
        return { ...options, async onPayload(payload, model) {
          const actual = await options.onPayload?.(payload, model) ?? payload;
          snapshot.cache = sentCacheMessages(model.api, actual);
          return actual;
        } };
      });
    },
    expect(ctx: ExtensionContext, messages: AgentMessage[]) {
      expected = { selected: ctx.model, thinkingLevel: ctx.thinkingLevel, messages };
    },
    clear() {
      expected = last = undefined;
    },
    stop() {
      stop?.();
      stop = undefined;
    },
    forPlanning(ctx: ExtensionContext, model: PlannerModel, history: AgentMessage[], settings: SettingsManager, prefixMode: boolean): PlanningSource {
      const blockImages = settings.getBlockImages();
      if (!prefixMode) {
        return { model, messages: providerMessages(history, blockImages), prefixMode };
      }
      const snapshot = last?.selected === model && last.thinkingLevel === ctx.thinkingLevel ? last : undefined;
      const end = snapshot ? providerPrefixEnd(snapshot.messages, history, blockImages, snapshot.messageCount) : -1;
      const reuse = snapshot && end >= 0;
      let messages = reuse ? providerMessages(history.slice(end), blockImages, snapshot.actual) : providerMessages(history, blockImages);
      if (!reuse && !getInitialSystemMessage(messages)) {
        // Some imported sessions have no recorded prompt or tools yet.
        const tools = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
        const declarations = pi.getActiveTools().map((name) => toToolDeclaration(tools.get(name)!));
        messages = normalizeContext({ systemPrompt: ctx.getSystemPrompt(), tools: declarations, messages }).messages;
      }
      return { model: snapshot?.model ?? model, messages, prefixMode, options: snapshot?.options, cache: snapshot?.cache };
    },
  };
}

type Block = Record<string, unknown>;
type WireMessage = { role: string; content?: string | Block[] | null };
type CacheMessages = WireMessage[];

function supportsExplicitBoundary(api: Api): boolean {
  return api === "anthropic-messages" || api === "bedrock-converse-stream" || api === "openai-completions";
}

function cacheMessages(payload: unknown): CacheMessages | undefined {
  if (!payload || typeof payload !== "object" || !("messages" in payload) || !Array.isArray(payload.messages)) return;
  // The adapters own the message schema. Payload hooks may also replace the body.
  return payload.messages as CacheMessages;
}

function sentCacheMessages(api: Api, payload: unknown): CacheMessages | undefined {
  const messages = cacheMessages(payload);
  const content = messages?.at(-1)?.content;
  const marker = api === "bedrock-converse-stream" ? "cachePoint" : "cache_control";
  if (Array.isArray(content) && content.some((block) => block[marker])) return messages;
}

const ANTHROPIC_CACHEABLE = new Set(["text", "image", "tool_result", "tool_addition", "tool_removal"]);

function cacheControlBoundary(messages: CacheMessages, input: string, completions: boolean, previous?: CacheMessages): void {
  const last = messages.at(-1);
  if (last?.role !== "user" || !Array.isArray(last.content)) return;
  const hint = last.content.at(-1);
  if (hint?.type !== "text" || hint.text !== input || !hint.cache_control) return;
  const marker = hint.cache_control;
  hint.cache_control = undefined;

  const preserve = previous && previous.length < messages.length ? previous : undefined;
  const oldTail = preserve?.at(-1)?.content;
  if (preserve && Array.isArray(oldTail)) {
    const i = oldTail.findLastIndex((block) => !!block.cache_control);
    const target = messages[preserve.length - 1];
    const original = target.content;
    const content = typeof original === "string" ? [{ type: "text", text: original }] : original?.slice();
    if (i >= 0 && content?.[i]) {
      content[i] = { ...content[i], cache_control: oldTail[i].cache_control };
      target.content = content;
      if (preserve.every((message, i) => isDeepStrictEqual(message, messages[i]))) return;
      target.content = original;
    }
  }

  for (let i = messages.length - 2; i >= 0; i--) {
    const message = messages[i];
    if (completions && message.role !== "user" && message.role !== "assistant" && message.role !== "tool") continue;
    if (typeof message.content === "string" && message.content) {
      message.content = [{ type: "text", text: message.content, cache_control: marker }];
      return;
    }
    if (!Array.isArray(message.content)) continue;
    for (let j = message.content.length - 1; j >= 0; j--) {
      const block = message.content[j];
      if (completions ? block.type === "text" : ANTHROPIC_CACHEABLE.has(block.type as string)) {
        block.cache_control ??= marker;
        return;
      }
    }
  }
}

function bedrockBoundary(messages: CacheMessages, input: string, previous?: CacheMessages): void {
  const last = messages.at(-1);
  if (last?.role !== "user" || !Array.isArray(last.content) || last.content.at(-2)?.text !== input) return;
  const marker = last.content.at(-1);
  if (!marker?.cachePoint) return;
  last.content.pop();
  const oldTarget = previous && previous.length < messages.length ? previous.at(-1)?.content : undefined;
  if (previous && Array.isArray(oldTarget) && oldTarget.at(-1)?.cachePoint) {
    const target = messages[previous.length - 1].content;
    if (Array.isArray(target)) {
      target.push(oldTarget.at(-1)!);
      if (previous.every((message, i) => isDeepStrictEqual(message, messages[i]))) return;
      target.pop();
    }
  }
  for (let i = messages.length - 2; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user" && Array.isArray(message.content)) {
      if (!message.content.at(-1)?.cachePoint) message.content.push(marker);
      return;
    }
  }
}

function retainCacheBoundary(api: Api, payload: unknown, input: string, previous?: CacheMessages): void {
  if (!supportsExplicitBoundary(api)) return;
  const messages = cacheMessages(payload);
  if (!messages) return;
  if (api === "bedrock-converse-stream") bedrockBoundary(messages, input, previous);
  else cacheControlBoundary(messages, input, api === "openai-completions", previous);
}
