/** Keep explicit provider cache boundaries off the planning-only user message. */

import { isDeepStrictEqual } from "node:util";
import type { Api } from "@earendil-works/pi-ai";

type Block = Record<string, unknown>;
type WireMessage = { role: string; content?: string | Block[] | null };
export type CacheMessages = WireMessage[];

export function supportsExplicitBoundary(api: Api): boolean {
  return api === "anthropic-messages" || api === "bedrock-converse-stream" || api === "openai-completions";
}

function cacheMessages(payload: unknown): CacheMessages | undefined {
  if (!payload || typeof payload !== "object" || !("messages" in payload) || !Array.isArray(payload.messages)) return;
  // The adapters own the message schema. Payload hooks may also replace the body.
  return payload.messages as CacheMessages;
}

export function sentCacheMessages(api: Api, payload: unknown): CacheMessages | undefined {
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

export function retainCacheBoundary(api: Api, payload: unknown, input: string, previous?: CacheMessages): void {
  if (!supportsExplicitBoundary(api)) return;
  const messages = cacheMessages(payload);
  if (!messages) return;
  if (api === "bedrock-converse-stream") bedrockBoundary(messages, input, previous);
  else cacheControlBoundary(messages, input, api === "openai-completions", previous);
}
